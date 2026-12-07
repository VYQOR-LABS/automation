type TraceEvent = {
  stage: string;
  status: string;
  input?: unknown;
  output?: unknown;
  error?: string | null;
  metadata?: unknown;
};

type Execution = {
  status: string;
  events: TraceEvent[];
};

type ExecutionDiagnostics = {
  configuredProvider?: string;
  configuredModel?: string;
  selectedModel?: string;
  invokedModel?: string;
  lastSuccessfulStage?: string;
  failureStage?: string;
  errorCode?: string;
  errorMessage?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getExecutionDiagnostics(execution: Execution): ExecutionDiagnostics {
  const events = execution.events ?? [];
  let diagnostics: ExecutionDiagnostics = {};
  let lastSuccessfulStage: string | undefined;
  let failureEvent: TraceEvent | undefined;
  for (const event of events) {
    const output = isRecord(event.output) ? event.output : {};
    const metadata = isRecord(event.metadata) ? event.metadata : {};
    const input = isRecord(event.input) ? event.input : {};
    if (event.status === 'completed') lastSuccessfulStage = event.stage;
    if (execution.status === 'failed' && event.status === 'failed' && event.stage !== 'request') {
      failureEvent = event;
    }
    if (event.stage === 'provider_resolution') {
      diagnostics = {
        ...diagnostics,
        ...(typeof output.configuredProvider === 'string'
          ? { configuredProvider: output.configuredProvider }
          : {}),
        ...(typeof output.configuredModel === 'string'
          ? { configuredModel: output.configuredModel }
          : {}),
      };
    }
    if (event.stage === 'request_planning' && event.status === 'completed') {
      diagnostics.selectedModel = typeof output.selectedModel === 'string'
        ? output.selectedModel
        : typeof output.model === 'string'
          ? output.model
          : undefined;
    }
    if (event.stage === 'model_input') {
      const requestModel = typeof input.model === 'string' ? input.model : undefined;
      diagnostics.invokedModel = typeof metadata.model === 'string'
        ? metadata.model
        : requestModel;
      if (!diagnostics.configuredProvider && typeof metadata.provider === 'string') {
        diagnostics.configuredProvider = metadata.provider;
      }
    }
  }
  if (execution.status === 'failed' && !failureEvent) {
    failureEvent = events.find((event) => event.stage === 'request' && event.status === 'failed');
  }
  if (failureEvent) {
    const output = isRecord(failureEvent.output) ? failureEvent.output : {};
    const requestFailure = events.find((event) => event.stage === 'request' && event.status === 'failed');
    const requestOutput = isRecord(requestFailure?.output) ? requestFailure.output : {};
    diagnostics = {
      ...diagnostics,
      failureStage: typeof requestOutput.failureStage === 'string'
        ? requestOutput.failureStage
        : failureEvent.stage,
      errorCode: typeof requestOutput.code === 'string'
        ? requestOutput.code
        : typeof output.code === 'string'
          ? output.code
          : 'Not recorded in this trace',
      errorMessage: typeof requestOutput.message === 'string'
        ? requestOutput.message
        : typeof output.message === 'string'
          ? output.message
          : failureEvent.error === 'AiProviderError'
            ? 'The AI provider could not complete the request; this trace does not contain its specific error code.'
            : failureEvent.error ?? 'The failure did not include an error message.',
    };
  }
  return {
    ...diagnostics,
    lastSuccessfulStage,
  };
}
