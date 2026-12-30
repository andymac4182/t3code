import type {
  CloudMachineSizeInput,
  CloudMachineSizeValues,
  CloudMachineSizing,
} from "@t3tools/contracts/cloudMachines";

export interface CloudMachineSizeFormState {
  /** As the person sees it, which can be ahead of the server for a moment. Null until it answers. */
  readonly sizing: CloudMachineSizing | null;
  /** The server has not said yet what the last change comes to. */
  readonly asking: boolean;
  /** Why the last question has no answer. */
  readonly error: unknown;
}

type Asked =
  | { readonly done: true; readonly sizing: CloudMachineSizing }
  | { readonly done: false; readonly error: unknown };

export const cloudMachineSizeValues = (
  inputs: ReadonlyArray<CloudMachineSizeInput>,
): CloudMachineSizeValues => Object.fromEntries(inputs.map(({ id, value }) => [id, value]));

/** For a form that nobody looks at yet. */
export const noCloudMachineSizeForm = () => () => {};

/**
 * The inputs with which a provider lets one say how large a machine is. Only the server knows
 * what fits together, so it is asked after each change, and its newest answer counts.
 */
export function createCloudMachineSizeForm(
  ask: (values: CloudMachineSizeValues) => Promise<Asked>,
) {
  const listeners = new Set<() => void>();
  let state: CloudMachineSizeFormState = { sizing: null, asking: false, error: null };
  let newest = 0;
  const become = (next: CloudMachineSizeFormState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const refresh = async () => {
    const mine = ++newest;
    become({ ...state, asking: true, error: null });
    const answer = await ask(
      state.sizing === null ? {} : cloudMachineSizeValues(state.sizing.inputs),
    );
    if (mine !== newest) return;
    become(
      answer.done
        ? { sizing: answer.sizing, asking: false, error: null }
        : { ...state, asking: false, error: answer.error },
    );
  };
  return {
    getState: () => state,
    /** The first one to look at it has the server asked. */
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (newest === 0) void refresh();
      return () => {
        listeners.delete(listener);
      };
    },
    /** Once more, after an error. */
    refresh,
    set: (id: string, value: string | number | null) => {
      const { sizing } = state;
      if (sizing === null) return Promise.resolve();
      const inputs = sizing.inputs.map((input): CloudMachineSizeInput => {
        if (input.id !== id) return input;
        if (input.kind === "choice") return typeof value === "string" ? { ...input, value } : input;
        return typeof value === "string" ? input : { ...input, value };
      });
      state = { ...state, sizing: { ...sizing, inputs, changed: [] } };
      return refresh();
    },
  };
}
