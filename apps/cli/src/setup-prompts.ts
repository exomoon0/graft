import { createInterface } from "node:readline/promises";

// The coding-agent opt-in only runs on a terminal without --yes, so
// CI and scripted installs never wait on input. There is no model sign-in any more: Graft needs
// no API key or model configuration to run.

export interface PromptDeps {
  interactive: boolean;
  ask: (question: string) => Promise<string>;
  say: (line: string) => void;
  /** Ids of coding agents with a config on this machine. */
  detectAgents: () => Promise<string[]>;
  connectAgents: () => Promise<void>;
}

/** Empty answers take the default; anything starting with y means yes. */
export function yes(answer: string, fallback: boolean): boolean {
  const text = answer.trim().toLowerCase();
  return text ? text.startsWith("y") : fallback;
}

export async function setupPrompts(deps: PromptDeps): Promise<string[]> {
  const asked: string[] = [];
  if (!deps.interactive) return asked;
  const question = async (text: string, fallback: boolean) => {
    asked.push(text);
    return yes(await deps.ask(`${text} ${fallback ? "[Y/n]" : "[y/N]"} `), fallback);
  };
  const agents = await deps.detectAgents().catch(() => []);
  if (
    agents.length &&
    (await question(
      `Add Graft's MCP server to these coding agents' configs (${agents.join(", ")})?`,
      false,
    ))
  )
    await deps.connectAgents();
  return asked;
}

export function terminalAsk(): (question: string) => Promise<string> {
  return async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  };
}
