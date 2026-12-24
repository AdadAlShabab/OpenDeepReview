/**
 * Optional opt-in Pyodide WASM bridge interface for advanced numeric/symbolic RLM checks.
 * Never loaded or imported unless explicitly enabled by user configuration.
 */
export interface PyodideBridgeOptions {
  enabled: boolean;
  indexUrl?: string;
  loadRuntime?: () => Promise<PyodideRuntimeLike>;
}

export interface PyodideRuntimeLike {
  runPythonAsync(code: string): Promise<unknown>;
  globals?: {
    set(name: string, value: unknown): void;
  };
}

export interface PyodideBridge {
  readonly enabled: boolean;
  isLoaded(): boolean;
  ensureLoaded(): Promise<void>;
  evaluateExpression(code: string, bindings?: Record<string, unknown>): Promise<{
    ok: boolean;
    output?: unknown;
    error?: string;
  }>;
}

export function createDisabledPyodideBridge(): PyodideBridge {
  return {
    enabled: false,
    isLoaded: () => false,
    ensureLoaded: async () => {
      throw new Error("Pyodide bridge is disabled (opt-in only).");
    },
    evaluateExpression: async () => ({
      ok: false,
      error: "Pyodide bridge is disabled (opt-in only).",
    }),
  };
}

export function createPyodideBridge(options: PyodideBridgeOptions): PyodideBridge {
  if (!options.enabled) {
    return createDisabledPyodideBridge();
  }

  let runtime: PyodideRuntimeLike | null = null;

  return {
    enabled: true,
    isLoaded: () => runtime !== null,
    async ensureLoaded(): Promise<void> {
      if (runtime) return;
      if (!options.loadRuntime) {
        throw new Error(
          "Pyodide runtime loader was not provided; cannot initialize opt-in bridge.",
        );
      }
      runtime = await options.loadRuntime();
    },
    async evaluateExpression(
      code: string,
      bindings?: Record<string, unknown>,
    ): Promise<{ ok: boolean; output?: unknown; error?: string }> {
      try {
        await this.ensureLoaded();
        if (!runtime) {
          return { ok: false, error: "Pyodide runtime failed to initialize." };
        }
        if (bindings && runtime.globals) {
          for (const [k, v] of Object.entries(bindings)) {
            runtime.globals.set(k, v);
          }
        }
        const output = await runtime.runPythonAsync(code);
        return { ok: true, output };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
