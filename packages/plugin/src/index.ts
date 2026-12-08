export { AideError, aideErrorDetails, type AideErrorOptions } from "@compforge/aide-common";
export { HarnessError, newHarnessError, asHarnessError, type AgentStatus } from "./harness.ts";
export type { Address, ChannelAddress, RequirementAddress } from "./address.ts";




export type {
  ConditionedStatus,
  ConditionStatus,
  ResourceCondition,
} from "./condition.ts";




export type {
  AnyResourceNamespace,
  ResourceNamespace,
} from "./namespace.ts";



export type {
  AideEventReference,
  DeferredHookStage,
  Hook,
  HookContext,
  HookStage,
  HookSubjectMap,
  HarnessInputDispatch,
  InlineHookStage,
} from "./hook.ts";

export type {
  CompletedHarnessValue,
  ApplicationMessage,
  HarnessInvocationInput,
  HarnessVerbInput,
  HarnessOperationInput,
  HarnessOperationValue,
  HarnessOperationResult,
  HarnessResult,
  HarnessValue,
  PluginVerbs,
  ReconcileContext,
  VerbResult,
} from "./reconcile-context.ts";
export {
  MAX_VERB_TIMEOUT_MS,
} from "./reconcile-context.ts";

export type {
  PluginContext,
  PluginControllerRegistry,
  PluginPrinters,
  PluginHookRegistry,
  PluginConfig,
  PluginDataDirectories,
  PluginInstance,
  PluginLogAttributes,
  PluginLogContext,
  PluginLogger,
  PluginLogLevel,
  PluginLogValue,
  PluginPackage,
  PluginLifecycle,
  PluginRuntimeContext } from "./package.ts";

export type {
  Controller,
  ReconcileRequest,
  ReconcileResult,
} from "./reconcile.ts";

export type {
  CreateEvent,
  DeleteEvent,
  EventResource,
  UpdateEvent,
} from "./event.ts";

export type {
  EventHandler,
  MapFunc,
} from "./handler.ts";

export type {
  ControllerSource,
  CronSource,
  Source,
  SourceContext,
  SourceSignal,
} from "./source.ts";

export { fsChildNameIndex, fsNameSegment } from "./fs.ts";
export type { FSNode, FSVirtualFile, FSReadContext, ResourceFSDefinition } from "./fs.ts";
export type { Watch } from "./watch.ts";

export type {
  ResourceRef,
  ResourceType,
  Resource,
  ResourceClient,
  ResourceReader,
  ResourcePrinter,
  ResourceWriter,
  ResourceMergePatch, ResourceJSONPatch, ResourcePatchOperation, ResourcePatch, ResourcePatchOptions,
  ResourceIndexCountOptions,
  ResourceListOptions,
  ResourcePageOptions,
  ResourcePage,
  ResourceMetadata,
  ResourceOwnerReference,
} from "./resource.ts";

export type { HarnessConfigurationSnapshot, ReconcileSnapshot, HarnessExecutionResult, HarnessToolCall } from "./snapshot.ts";
export type { ResourceCommit } from "./resource.ts";
export type * from "./connectors/index.ts";

export type { ExecutionAssociation } from "./reconcile-context.ts";
export { iconFor } from "./icon.ts";

export type { ResourceDefinition, ResourceRetention, ResourceSchema, ResourceValidator, ResourceValidationContext } from "./resource.ts";

export { ResourceAlreadyExists, isResourceVersionConflict, retryOnConflict, ResourceVersionConflict, ResourceIncarnationChanged, ResourceExpired, ResourceContinueInvalid } from "./resource.ts";

export { STREAM_TYPE } from "./stream.ts";
export type { Stream, StreamRef, StreamStatus, StreamRecord, StreamEvent, StreamReference, StreamReader } from "./stream.ts";
