export type EnvVarSpec = {
  name: string;
  value?: string;
  secretKeyRef?: { name: string; key: string };
};

export type KoreAppSpec = {
  source: "image" | "git";
  image?: string;
  port: number;
  replicas?: number;
  resources?: { cpu?: string; memory?: string };
  command?: string[];
  args?: string[];
  healthcheck?: {
    test: string[];
    interval?: number;
    timeout?: number;
    retries?: number;
    startPeriod?: number;
  };
  env?: EnvVarSpec[];
  envFrom?: { secretRef: { name: string } }[];
  domains?: { host: string; staging?: boolean }[];
  database?: { name: string; envVar?: string };
  volumes?: { name: string; mountPath: string; size: string }[];
};

export type KoreAppStatus = {
  phase?: string;
  observedGeneration?: number;
  currentImage?: string;
  url?: string;
  replicas?: number;
  readyReplicas?: number;
  selector?: string;
  conditions?: {
    type: string;
    status: "True" | "False" | "Unknown";
    observedGeneration?: number;
    lastTransitionTime: string;
    reason: string;
    message: string;
  }[];
  domains?: { host: string; phase?: string; message?: string }[];
};

export type KoreApp = {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    resourceVersion?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    // Typed as Date to satisfy client-node's KubernetesObject; at runtime it's
    // an ISO string — we only ever truthy-check it.
    deletionTimestamp?: Date;
    finalizers?: string[];
  };
  spec: KoreAppSpec;
  status?: KoreAppStatus;
};

export const GROUP = "korepush.io";
export const VERSION = "v1alpha1";
export const PLURAL = "koreapps";
export const KORESPACES = "korespaces";
export const KOREDATABASES = "koredatabases";

export type KoreDatabaseSpec = {
  engine?: string;
  version?: number;
  storage?: string;
  instances?: number;
};

export type KoreDatabaseStatus = {
  phase?: string;
  connectionSecret?: string;
  readyInstances?: number;
  observedGeneration?: number;
  conditions?: {
    type: string;
    status: "True" | "False" | "Unknown";
    observedGeneration?: number;
    lastTransitionTime: string;
    reason: string;
    message: string;
  }[];
};

export type KoreDatabase = {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    resourceVersion?: string;
    labels?: Record<string, string>;
    deletionTimestamp?: Date;
    finalizers?: string[];
  };
  spec: KoreDatabaseSpec;
  status?: KoreDatabaseStatus;
};

export type KoreSpaceSpec = {
  displayName?: string;
  quota?: {
    requestsCpu?: string;
    requestsMemory?: string;
    limitsCpu?: string;
    limitsMemory?: string;
    pods?: string;
    requestsStorage?: string;
    persistentVolumeClaims?: string;
  };
};

export type KoreSpaceStatus = {
  phase?: string;
  namespace?: string;
  observedGeneration?: number;
  conditions?: {
    type: string;
    status: "True" | "False" | "Unknown";
    observedGeneration?: number;
    lastTransitionTime: string;
    reason: string;
    message: string;
  }[];
};

// Cluster-scoped (no metadata.namespace).
export type KoreSpace = {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    uid?: string;
    generation?: number;
    resourceVersion?: string;
    labels?: Record<string, string>;
    deletionTimestamp?: Date;
    finalizers?: string[];
  };
  spec: KoreSpaceSpec;
  status?: KoreSpaceStatus;
};
