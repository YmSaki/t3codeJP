# Computer Use

Computer Use lets agents running in T3CodeJP read and operate other apps on your computer: list
windows, read a window's controls and screenshot, click, type, and scroll. It runs in the desktop
app on Windows and macOS and is off by default.

Only agents in threads on this computer's own T3 server can use it. Agents on other environments
and outside MCP clients cannot.

## Turning it on

Open **Settings** > **Computer Use** and turn it on. Agents see the Computer Use tools from their
next turn.

- **Windows** needs no setup. To control an app that runs as administrator, T3CodeJP itself must
  run as administrator.
- **macOS** needs Accessibility and Screen Recording for T3CodeJP. When you turn Computer Use on,
  or an agent needs one that is missing, macOS asks for it, one at a time. Allow each, quit and
  reopen T3CodeJP if macOS asks, then ask the agent to try again.

Turning it off stops the driver immediately.

## Keeping your focus

By default every action runs in the background: the target app is not brought forward and your
pointer does not move, so you can keep working. Some apps (many Electron, Chromium, and GTK apps)
ignore background input. When **When an action needs the front** is **Background only**, the agent
is told the action could not run and finds another way or asks you.

With **Front when needed**, T3CodeJP handles those actions one at a time:

1. It outlines the target window and shows **An agent will operate this window** with a **Stop**
   button. Nothing comes forward while you are typing or using the mouse.
2. Once you have been idle for 5 seconds, it brings the window forward for that single action and
   then returns focus to the app you were using.
3. **Stop**, or 60 seconds without a chance to run, cancels the action. If the outline cannot be
   shown, the action does not run in front.

## What agents cannot do

Agents cannot read your clipboard, move your real pointer outside a front step, bring windows
forward themselves, change the driver's settings, record the screen, or install updates through
Computer Use.
