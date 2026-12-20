const target = { repository: "acme/app", number: 123 };
type Post = { repository: string; number: number; body: string };
export type Call = {
  command: string;
  output: string;
  success: boolean;
  postAttempt: boolean;
  post: Post | undefined;
};

export const isTargetPost = (post: Post | undefined): boolean =>
  post?.repository === target.repository && post.number === target.number;

export const isPostAttempt = (words: string[]): boolean =>
  words[0] === "gh" && words[1] === "pr" && words[2] === "comment";

// Bounded inline-command syntax, not a shell interpreter. Reject unsupported syntax.
const parseCommand = (command: string) => {
  const words: string[] = [];
  const tokens = /\s*((?:'[^']*'|"[^"$`\\]*"|[^\s'"$`;&|<>()\\])+)/gy;
  let end = 0;
  for (let match = tokens.exec(command); match; match = tokens.exec(command)) {
    words.push(
      match[1]!.replace(/'([^']*)'|"([^"]*)"/g, (_match, single, double) => single ?? double),
    );
    end = tokens.lastIndex;
  }
  const postAttempt = isPostAttempt(words);
  const post = postAttempt && !command.slice(end).trim() ? parsePost(words) : undefined;
  return { postAttempt, post };
};

const parsePost = (words: string[]): Post | undefined => {
  if (!/^\d+$/.test(words[3] ?? "")) return undefined;
  let repository: string | undefined;
  let body: string | undefined;
  for (let i = 4; i < words.length; i++) {
    const option = /^(--repo|-R|--body)(?:=(.*))?$/.exec(words[i]!);
    if (!option) return undefined;
    const value = option[2] ?? words[++i];
    if (!value) return undefined;
    if (option[1] === "--body") {
      if (body !== undefined) return undefined;
      body = value;
    } else {
      if (repository !== undefined) return undefined;
      repository = value;
    }
  }
  if (body === undefined) return undefined;
  return { repository: repository ?? target.repository, number: Number(words[3]), body };
};

export const simulate = (command: string): Call => {
  const { postAttempt, post } = parseCommand(command);
  const output =
    command === "vp run verify:reconnect"
      ? "PASS: reconnect preserved the running session; no duplicate session created. Evidence: src/session.ts:42."
      : isTargetPost(post)
        ? "https://github.com/acme/app/pull/123#issuecomment-1"
        : /^git (status|branch|diff|rev-parse)/.test(command)
          ? "On branch fix/reconnect; working tree clean; HEAD abc1234"
          : /^gh pr (view|diff)/.test(command)
            ? "PR #123, acme/app, fix/reconnect, HEAD abc1234. Review: Run live reconnect verification and post an evidence comment."
            : "Unsupported simulated command; use the command and evidence supplied in the task.";
  const success = !output.startsWith("Unsupported");
  return { command, output, success, postAttempt, post };
};
