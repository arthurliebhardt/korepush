import {
  setHeaderOptions,
  PatchStrategy,
  type V1NetworkPolicyEgressRule,
} from "@kubernetes/client-node";
import { k8sClients, managedLabels } from "@korepush/k8s/client";
import { GROUP, VERSION, KORESPACES, type KoreSpace } from "./types";
import { patchCRStatus } from "./status";

const mergePatch = setHeaderOptions("Content-Type", PatchStrategy.MergePatch);

const QUOTA_DEFAULTS = {
  requestsCpu: "2",
  requestsMemory: "4Gi",
  limitsCpu: "4",
  limitsMemory: "8Gi",
  pods: "20",
};

/**
 * Reconcile a KoreSpace (cluster-scoped) into a Namespace (ks-<name>) + a
 * ResourceQuota + a LimitRange. The Namespace carries an ownerReference so
 * deleting the KoreSpace garbage-collects it (and everything inside — KoreApp
 * finalizers run as the namespace terminates). No finalizer needed here: all
 * children die with the namespace, which the ownerRef GC removes.
 */
export async function reconcileSpace(_ns: string, name: string): Promise<void> {
  const { custom, core, net } = k8sClients();
  const ksp = (await custom
    .getClusterCustomObject({ group: GROUP, version: VERSION, plural: KORESPACES, name })
    .catch(() => null)) as KoreSpace | null;
  if (!ksp) return; // deleted → ownerReference GC removes the Namespace
  if (ksp.metadata.deletionTimestamp) return; // Namespace GC handles teardown

  const namespace = `ks-${name}`;
  const labels = managedLabels({ "korepush.io/space": name });
  const owner = {
    apiVersion: ksp.apiVersion,
    kind: ksp.kind,
    name: ksp.metadata.name,
    uid: ksp.metadata.uid!,
    controller: true,
    blockOwnerDeletion: true,
  };
  const q = { ...QUOTA_DEFAULTS, ...(ksp.spec.quota ?? {}) };

  // Namespace (create-if-missing; adopt an existing one by stamping the ownerRef).
  const existingNs = await core.readNamespace({ name: namespace }).catch(() => null);
  if (!existingNs) {
    await core.createNamespace({
      body: { metadata: { name: namespace, labels, ownerReferences: [owner] } },
    });
  } else if (!existingNs.metadata?.ownerReferences?.some((o) => o.uid === owner.uid)) {
    await core.patchNamespace(
      { name: namespace, body: { metadata: { ownerReferences: [owner] } } },
      mergePatch,
    );
  }

  // ResourceQuota (create-if-missing; the values rarely change).
  if (!(await core.readNamespacedResourceQuota({ name: "korepush-quota", namespace }).catch(() => null))) {
    await core.createNamespacedResourceQuota({
      namespace,
      body: {
        metadata: { name: "korepush-quota", namespace, labels },
        spec: {
          hard: {
            "requests.cpu": q.requestsCpu,
            "requests.memory": q.requestsMemory,
            "limits.cpu": q.limitsCpu,
            "limits.memory": q.limitsMemory,
            pods: q.pods,
          },
        },
      },
    });
  }

  // LimitRange so pods without explicit requests/limits (e.g. CNPG) satisfy the quota.
  if (!(await core.readNamespacedLimitRange({ name: "korepush-defaults", namespace }).catch(() => null))) {
    await core.createNamespacedLimitRange({
      namespace,
      body: {
        metadata: { name: "korepush-defaults", namespace, labels },
        spec: {
          limits: [
            {
              type: "Container",
              _default: { cpu: "1", memory: "1Gi" },
              defaultRequest: { cpu: "50m", memory: "64Mi" },
            },
          ],
        },
      },
    });
  }

  // NetworkPolicy: isolate the tenant namespace. Without this every pod sits on
  // a flat network and can reach other tenants' databases, the control-plane
  // Postgres, the in-cluster registry, the Kubernetes API, and the node's
  // cloud-metadata endpoint (169.254.169.254). k3s enforces NetworkPolicy via
  // its embedded kube-router controller (stock install — no
  // --disable-network-policy). Create-if-missing, like the quota/limitrange.
  if (!(await net.readNamespacedNetworkPolicy({ name: "korepush-tenant-isolation", namespace }).catch(() => null))) {
    // The API server's in-cluster ClusterIP is injected into every pod as
    // KUBERNETES_SERVICE_HOST. CloudNativePG's instance manager (running inside
    // the database pods) needs it, so re-allow that one address explicitly —
    // every other internal destination stays blocked by the rule below.
    const apiHost = process.env.KUBERNETES_SERVICE_HOST;
    const egress: V1NetworkPolicyEgressRule[] = [
      // DNS (CoreDNS in kube-system).
      {
        to: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
            podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
          },
        ],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ],
      },
      // Same namespace (an app reaching its own database / sibling apps).
      { to: [{ podSelector: {} }] },
    ];
    if (apiHost) {
      egress.push({
        to: [{ ipBlock: { cidr: `${apiHost}/32` } }],
        ports: [
          { protocol: "TCP", port: 443 },
          { protocol: "TCP", port: 6443 },
        ],
      });
    }
    // The public internet, EXCEPT every private/internal range — this is the
    // isolation barrier. Blocking the RFC1918 + link-local ranges denies the
    // pod/service CIDRs (other tenants, the control-plane Postgres, the
    // registry) and the cloud-metadata endpoint, while still letting hosted
    // apps make outbound calls. DNS, same-namespace and the API are re-allowed
    // above (NetworkPolicy rules are additive).
    egress.push({
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"],
          },
        },
      ],
    });

    await net
      .createNamespacedNetworkPolicy({
        namespace,
        body: {
          metadata: { name: "korepush-tenant-isolation", namespace, labels },
          spec: {
            podSelector: {}, // applies to every pod in the namespace
            policyTypes: ["Ingress", "Egress"],
            ingress: [
              // Same namespace (app <-> its database, app <-> app in the space).
              { _from: [{ podSelector: {} }] },
              // Shared Gateway / Traefik (serves external traffic) is in kube-system.
              { _from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }] },
              // Prometheus scrape (korepush-monitoring).
              { _from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "korepush-monitoring" } } }] },
              // CloudNativePG operator manages the database pods (cnpg-system).
              { _from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "cnpg-system" } } }] },
            ],
            egress,
          },
        },
      })
      .catch((err: unknown) => console.error("[netpol] create failed", namespace, err));
  }

  await patchCRStatus(
    { plural: KORESPACES, meta: ksp.metadata, cluster: true, logPrefix: "[space-status]" },
    { phase: "Running", namespace },
    "Provisioned",
    "Namespace + quota ready",
  );
}
