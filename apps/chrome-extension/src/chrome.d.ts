// The few extension APIs this extension calls, so it needs no @types/chrome dependency.
declare namespace chrome {
  export namespace runtime {
    const id: string;
    function getManifest(): { version: string };
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    const onMessage: {
      addListener(
        listener: (
          message: unknown,
          sender: unknown,
          sendResponse: (response: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    const onStartup: { addListener(listener: () => void): void };
    const onInstalled: { addListener(listener: () => void): void };
  }
  export namespace storage {
    const local: {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  }
  export namespace alarms {
    function create(name: string, info: { periodInMinutes: number }): Promise<void>;
    const onAlarm: { addListener(listener: (alarm: { name: string }) => void): void };
  }
  export namespace i18n {
    function getMessage(name: string, substitutions?: string | string[]): string;
  }
}
