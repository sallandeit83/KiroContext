export type KeepaliveTransportMode = 'ide-command' | 'acp-v3' | 'alert-fallback';

export interface KeepaliveSendResult {
  readonly ok: boolean;
  readonly mode: KeepaliveTransportMode;
  readonly message: string;
}

export interface KeepaliveTransportPort {
  readonly mode: KeepaliveTransportMode;
  readonly label: string;
  readonly hint: string;
  readonly supportsAutoSend: boolean;
  isAvailable(): Promise<boolean>;
  send(sessionId: string, promptText: string): Promise<KeepaliveSendResult>;
}
