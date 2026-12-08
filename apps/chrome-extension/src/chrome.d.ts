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
  export namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      pendingUrl?: string;
      title?: string;
      groupId?: number;
      windowId?: number;
    }
    function create(properties: { url?: string; active?: boolean }): Promise<Tab>;
    function get(tabId: number): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function group(options: { tabIds: number[]; groupId?: number }): Promise<number>;
  }
  export namespace tabGroups {
    function update(
      groupId: number,
      properties: { title?: string; color?: string; collapsed?: boolean },
    ): Promise<unknown>;
  }
  export namespace i18n {
    function getMessage(name: string, substitutions?: string | string[]): string;
  }
  export namespace _debugger {
    interface Debuggee {
      tabId?: number;
      sessionId?: string;
    }
    function attach(target: Debuggee, version: string): Promise<void>;
    function detach(target: Debuggee): Promise<void>;
    function sendCommand(
      target: Debuggee,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<unknown>;
    const onEvent: {
      addListener(listener: (source: Debuggee, method: string, params?: unknown) => void): void;
    };
    const onDetach: {
      addListener(listener: (source: Debuggee, reason: string) => void): void;
    };
  }
  export { _debugger as debugger };
}
