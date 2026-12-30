import type { ConnectDeviceOperation, ConnectDeviceFrame } from "@t3tools/contracts/device";
import type { DeviceStreamClient } from "@t3tools/client-runtime/device/stream";

export async function sendDeviceOperation(
  client: Pick<DeviceStreamClient, "sendTouch" | "sendText">,
  operation: ConnectDeviceOperation,
  grantId: string,
  signal: AbortSignal,
) {
  if (signal.aborted || document.hidden || operation.action === "screen") return;
  if (operation.grantId !== grantId) throw new Error("Device permission changed");
  if (operation.action === "text") {
    client.sendText(operation.text);
    return;
  }
  let x = operation.x,
    y = operation.y;
  client.sendTouch("begin", x, y);
  try {
    if (operation.action === "swipe") {
      for (let i = 1; i <= 12; i++) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 20));
        if (signal.aborted || document.hidden) return;
        x = operation.x + ((operation.toX - operation.x) * i) / 12;
        y = operation.y + ((operation.toY - operation.y) * i) / 12;
        client.sendTouch("move", x, y);
      }
    }
  } finally {
    client.sendTouch("end", x, y);
  }
}

export function deviceFrame(
  source: HTMLCanvasElement,
  rotation: number,
  grantId: string,
): ConnectDeviceFrame | null {
  const { width, height } = source;
  if (!width || !height) return null;
  const scale = Math.min(1, 900 / Math.max(width, height));
  const sideways = Math.abs(rotation) === 90;
  const frame = document.createElement("canvas");
  frame.width = Math.round((sideways ? height : width) * scale);
  frame.height = Math.round((sideways ? width : height) * scale);
  const context = frame.getContext("2d");
  if (!context) return null;
  context.translate(frame.width / 2, frame.height / 2);
  context.rotate((rotation * Math.PI) / 180);
  context.scale(scale, scale);
  context.drawImage(source, -width / 2, -height / 2);
  const data = frame.toDataURL("image/png").split(",")[1];
  if (!data || data.length > 2500000) return null;
  return {
    grantId,
    screenshot: { mimeType: "image/png", width: frame.width, height: frame.height, data },
  };
}
