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
  // Cap total persistent storage + PVC count so a tenant can't fill the node's
  // disk via unbounded local-path volumes (app volumes + database storage). A
  // single PVC is also bounded by this total. Overridable per space via
  // KoreSpace.spec.quota; a default Postgres database is 5Gi.
  requestsStorage: "20Gi",
  persistentVolumeClaims: "12",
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

  // ResourceQuota. Create with the full hard limits, or — if it predates the
  // storage caps below — backfill just the storage keys onto the live quota
  // (merge-patch leaves the cpu/memory/pods limits already in force untouched).
  const quotaHard: Record<string, string> = {
    "requests.cpu": q.requestsCpu,
    "requests.memory": q.requestsMemory,
    "limits.cpu": q.limitsCpu,
    "limits.memory": q.limitsMemory,
    pods: q.pods,
    "requests.storage": q.requestsStorage,
    persistentvolumeclaims: q.persistentVolumeClaims,
  };
  const existingQuota = await core
    .readNamespacedResourceQuota({ name: "korepush-quota", namespace })
    .catch(() => null);
  if (!existingQuota) {
    await core.createNamespacedResourceQuota({
      namespace,
      body: { metadata: { name: "korepush-quota", namespace, labels }, spec: { hard: quotaHard } },
    });
  } else if (existingQuota.spec?.hard?.["requests.storage"] === undefined) {
    await core.patchNamespacedResourceQuota(
      {
        name: "korepush-quota",
        namespace,
        body: {
          spec: {
            hard: {
              "requests.storage": q.requestsStorage,
              persistentvolumeclaims: q.persistentVolumeClaims,
            },
          },
        },
      },
      mergePatch,
    );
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
    // k3s defaults; override on the operator if the cluster was installed with
    // custom --cluster-cidr / --service-cidr.
    const podCidr = process.env.KOREPUSH_POD_CIDR ?? "10.42.0.0/16";
    const serviceCidr = process.env.KOREPUSH_SERVICE_CIDR ?? "10.43.0.0/16";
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
      // The public internet, EXCEPT the cluster's pod + service CIDRs and the
      // cloud-metadata endpoint — this is the isolation barrier. Blocking those
      // two CIDRs denies every in-cluster ClusterIP (kube-proxy DNATs it to a
      // pod in the pod CIDR) and every direct pod IP: other tenants' databases,
      // the control-plane Postgres, and the registry. The Kubernetes API stays
      // reachable because its Service DNATs to the node IP (outside both CIDRs),
      // so CloudNativePG's instance manager keeps working without an explicit
      // allow. DNS + same-namespace are re-allowed above (rules are additive).
      {
        to: [
          {
            ipBlock: {
              cidr: "0.0.0.0/0",
              except: [podCidr, serviceCidr, "169.254.0.0/16"],
            },
          },
        ],
      },
    ];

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
