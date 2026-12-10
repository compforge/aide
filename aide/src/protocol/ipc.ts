import { asHarnessError, type HarnessError } from "@compforge/aide-plugin";
import { AideError, aideErrorDetails, type AideErrorOptions } from "@compforge/aide-common";
import { DeliveryError, deliveryFailure, type DeliveryFailure } from "@compforge/aide-connector";
import type { RuntimeScope } from "./runtime.ts";
import type { ReconcileScope, ReconcileKey } from "./reconcile.ts";
import type { ConnectorRequest } from "./connectors.ts";
import type { PluginDataDirectories, PluginInstance, PluginLogLevel, PluginLogContext, HookStage, Resource, ResourceIndexCountOptions, ResourceListOptions, ResourcePageOptions, ResourcePatch, ResourcePatchOptions, ResourceOwnerReference, ResourceRef, ResourceNamespace, ResourceType } from "@compforge/aide-plugin";
import type {
  ExecutionScope,
  VerbRequest,
} from "./verbs.ts";

export interface PluginLogRecord {
  readonly level: PluginLogLevel;
  readonly message: string;
  readonly context?: PluginLogContext;
}

export interface PluginPackageEntry {
  readonly pluginId: string;
  readonly version: string;
  readonly entryUrl: string;
  /** Pure resource declarations loaded in Host separately from the Runner activation entry. */
  readonly resourcesUrl?: string;
}

export interface HookRegistration {
  readonly kind: "hook";
  readonly hookId: string;
  readonly stage: HookStage;
  readonly timeoutMs?: number;
  readonly handlerId: string;
}


export interface ControllerRegistration {
  readonly controllerName?: string;
  readonly kind: "controller";
  readonly watchTypes?: readonly ResourceType[];
  readonly controllerId: string;
  readonly resourceType: ResourceType;
}

export type PluginRegistration =
  | HookRegistration
  | ControllerRegistration;

export interface ActivationResult {
  readonly registrations: readonly PluginRegistration[];
}

export type RunnerRequest =
  | { readonly method: "controllers.settled" }
  | { readonly method: "controller.start"; readonly controllerId: string; readonly maxTotalConcurrency: number; readonly retryBackoff: { initialDelayMs: number; maxDelayMs: number } }
  | { readonly method: "controller.enqueue"; readonly controllerId: string; readonly key: ReconcileKey }
  | { readonly method: "controller.change"; readonly controllerId: string; readonly change: { kind: string; resource: Resource<unknown, unknown>; oldResource?: Resource<unknown, unknown> } }
  | { readonly method: "controller.stop"; readonly controllerId: string }

  | {
      readonly method: "activate";
      readonly entry: PluginPackageEntry;
      readonly instance: PluginInstance;
      readonly runtime: RuntimeScope;
      readonly dataDirs: PluginDataDirectories;
    }
  | {
      readonly method: "invoke";
      readonly handlerId: string;
      readonly args: readonly unknown[];
    }
  | {
      readonly method: "close";
    };

/** Bounded controller discovery transfers identities, never resource payloads. */
export interface ControllerResourcePage {
  readonly items: readonly ResourceRef[];
  readonly metadata: { readonly resourceVersion: string; readonly continue: string };
}

export type HostRequest =
  | { readonly method: "controller.scan"; readonly scope: ReconcileScope; readonly continue?: string }
  | { readonly method: "printer.describe" | "printer.summarize"; readonly resource: Readonly<Resource<unknown, unknown>> }
  | { readonly method: "controller.begin"; readonly key: ReconcileKey }
  | { readonly method: "controller.finish"; readonly scope: ExecutionScope; readonly resource: Resource<unknown, unknown>; readonly requeueAfterMs?: number; readonly failed?: string }
  | { readonly method: "controller.schedule"; readonly key: ReconcileKey; readonly nextAt: string }

  | { readonly method: "resource.countByIndex"; readonly type: ResourceType; readonly options: ResourceIndexCountOptions }
  | { readonly method: "resource.commit"; readonly writes: readonly import("@compforge/aide-plugin").ResourceCommit[] }
  | { readonly method: "resource.replace"; readonly resource: Resource<unknown, unknown>; readonly spec: unknown; readonly status: unknown }
  | { readonly method: "connector.request"; readonly request: ConnectorRequest }
  | {
      readonly method: "verb.invoke";
      readonly context: ExecutionScope;
      readonly request: VerbRequest;
    }
  | {
      readonly method: "resource.get";
      readonly ref: ResourceRef;
    }
  | {
      readonly method: "resource.page";
      readonly type: ResourceType;
      readonly options: ResourcePageOptions;
    }
  | {
      readonly method: "resource.list";
      readonly type: ResourceType;
      readonly options?: ResourceListOptions;
    }
  | {
      readonly method: "resource.create";
      readonly type: ResourceType;
      readonly init: {
        readonly name: string;
        readonly namespace?: ResourceNamespace;
        readonly labels?: Readonly<Record<string, string>>;
        readonly annotations?: Readonly<Record<string, string>>;
        readonly owner?: ResourceOwnerReference;
        readonly spec: unknown;
        readonly status?: unknown;
      };
    }
  | {
      readonly method: "resource.delete";
      readonly type: ResourceType;
      readonly name: string;
      readonly namespace?: ResourceNamespace;
      readonly preconditions?: { readonly uid: string; readonly resourceVersion: string };
    }
  | {
      readonly method: "resource.patch";
      readonly resource: Readonly<Resource<unknown, unknown>>;
      readonly patch: ResourcePatch;
      readonly options?: ResourcePatchOptions;
    }
  | {
      readonly method: "resource.patchMetadata";
      readonly resource: Readonly<Resource<unknown, unknown>>;
      readonly patch: {
        readonly labels?: Readonly<Record<string, string | null>>;
        readonly annotations?: Readonly<Record<string, string | null>>;
      };
    }
  | {
      readonly method: "resource.patchStatus";
      readonly resource: Readonly<Resource<unknown, unknown>>;
      readonly patch: Readonly<Record<string, unknown>>;
      readonly options?: ResourcePatchOptions;
    };

export type HostOperation = Record<string, string | number | null> & { method: string };
/** Whitelist identity and cardinality; never log request payloads, resource bodies or cursors. */
export function hostOperation(request: HostRequest): HostOperation {
  const operation: HostOperation = { method: request.method };
  const ref = request.method === "resource.get" ? request.ref
    : "resource" in request ? { kind: request.resource.kind, ...request.resource.metadata }
    : "type" in request ? request.type : undefined;
  if (ref) {
    operation.resourceKind = ref.kind;
    if ("name" in ref && typeof ref.name === "string") operation.resourceName = ref.name;
    if ("namespace" in ref && typeof ref.namespace === "string") operation.namespace = ref.namespace;
  }
  if (request.method === "resource.create") { operation.resourceName = request.init.name; operation.namespace = request.init.namespace ?? null; }
  if (request.method === "resource.delete") { operation.resourceName = request.name; operation.namespace = request.namespace ?? null; }
  if (request.method === "resource.list" || request.method === "resource.page") operation.namespace = request.options?.namespace ?? null;
  if (request.method === "resource.page") { operation.limit = request.options.limit; operation.continued = Number(!!request.options.continue); operation.consistency = request.options.consistency ?? "consistent"; }
  if (request.method === "resource.commit") operation.writeCount = request.writes.length;
  return operation;
}

export interface RunnerSignal {
  readonly kind: "log";
  readonly record: PluginLogRecord;
}

export interface SerializedError {
  readonly aide?: AideErrorOptions;
  readonly delivery?: DeliveryFailure;
  readonly harness?: AideErrorOptions & Pick<HarnessError, "agent">;
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: SerializedError;
}

export interface ParentCall {
  readonly kind: "parent-call";
  readonly callId: number;
  readonly request: RunnerRequest;
}

export type ChildReply =
  | {
      readonly kind: "child-reply";
      readonly callId: number;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly kind: "child-reply";
      readonly callId: number;
      readonly ok: false;
      readonly error: SerializedError;
    };

export interface ChildCall {
  readonly kind: "child-call";
  readonly callId: number;
  /** Correlates resource/printer waits with a Reconcile; never grants execution authority. */
  readonly executionId?: string;
  readonly request: HostRequest;
}

export type ParentReply =
  | {
      readonly kind: "parent-reply";
      readonly callId: number;
      readonly hostElapsedMs?: number;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly kind: "parent-reply";
      readonly callId: number;
      readonly hostElapsedMs?: number;
      readonly ok: false;
      readonly error: SerializedError;
    };

export type ParentMessage =
  | ParentCall
  | ParentReply;

export type ChildMessage =
  | ChildReply
  | ChildCall
  | RunnerSignal;

export function serializedError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const aide = aideErrorDetails(error), delivery = deliveryFailure(error), harness = asHarnessError(error);
    return {
      ...(aide ? { aide } : {}),
      ...(delivery ? { delivery } : {}),
      ...(harness ? { harness: { ...aide!, ...(harness.agent ? { agent: harness.agent } : {}) } } : {}),
      name: error.name,
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
      ...(error.cause === undefined
        ? {}
        : { cause: serializedError(error.cause) }),
    };
  }
  return {
    name: "Error",
    message: String(error),
  };
}

export function restoredError(error: SerializedError): Error {
  const delivery = error.delivery && deliveryFailure({ name: "DeliveryError", failure: error.delivery });
  const details = aideErrorDetails(error.aide);
  const harness = error.harness && asHarnessError({ ...error.harness, name: "HarnessError" });
  const restored: Error = harness ?? (delivery ? new DeliveryError(delivery) : details ? new AideError(details) : new Error(error.message));
  if (error.cause !== undefined) restored.cause = restoredError(error.cause);
  restored.name = error.name;
  if (error.stack !== undefined) restored.stack = error.stack;
  return restored;
}
