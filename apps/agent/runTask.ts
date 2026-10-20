import type { ChatFunctionTool, ChatMessages, ChatResult, ChatToolCall } from '@openrouter/sdk/models';
import { OpenRouter } from '@openrouter/sdk';
import { CommandExitError, Sandbox } from 'e2b';
import { resolve } from 'node:path';
import { createInstallationToken, getAppBotIdentity, revokeInstallationToken } from './github';

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

if (!OPENROUTER_API_KEY) {
  throw new Error('Set OPENROUTER_API_KEY in apps/agent/.env');
}

if (!process.env.E2B_API_KEY) {
  throw new Error('Set E2B_API_KEY in apps/agent/.env');
}

const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH } = process.env;

if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY_PATH) {
  throw new Error('Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH in apps/agent/.env');
}

const openRouter = new OpenRouter({
  apiKey: OPENROUTER_API_KEY,
});

const githubApp = {
  appId: GITHUB_APP_ID,
  privateKey: await Bun.file(GITHUB_APP_PRIVATE_KEY_PATH).text(),
};

// everything the worker needs to know to run one task
export type Task = {
  repoOwner: string;
  repoName: string;
  prompt: string;
  installationId: string;
};

// state that belongs to one running task; passed down so parallel tasks never share a sandbox
type TaskContext = {
  sandbox: Sandbox;
  repoPath: string;
  subAgentCount: number;
};

const baseTools: ChatFunctionTool[] = [
  {
    type: 'function',
    function: {
      name: 'bash',
      description:
        'Run a bash command and return its stdout, stderr and exit code.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string'
          },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Reads the file at the given path',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string'
          },
        },
        required: ['path'],
      },
    },
  },
];

const subAgentTool: ChatFunctionTool = {
  type: 'function',
  function: {
    name: 'sub_agent',
    description:
      'Delegate a difficult, self-contained task (deep investigation, multi-step analysis, tracing logic across many files) to a sub-agent. The sub-agent has its own fresh context and the same bash/read_file tools, but cannot see this conversation, so describe the task and any relevant context fully. Returns the sub-agent\'s final report.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'A complete, standalone description of what the sub-agent should do and what it should report back.',
        },
      },
      required: ['task'],
    },
  },
};

// main agent is depth 0; sub-agents can nest up to this many levels below it
const MAX_SUB_AGENT_DEPTH = 3;
// total sub-agents allowed per task, at any depth
const MAX_SUB_AGENTS = 5;

// agents at the deepest level only get the base tools, so they can't spawn more sub-agents
function toolsForDepth(depth: number): ChatFunctionTool[] {
  return depth < MAX_SUB_AGENT_DEPTH ? [...baseTools, subAgentTool] : baseTools;
}

// one huge tool result (e.g. listing node_modules) can flood the context, so cap each output
const MAX_TOOL_OUTPUT_CHARS = 10_000;

function truncate(output: string) {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) {
    return output;
  }
  return `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...[truncated ${output.length - MAX_TOOL_OUTPUT_CHARS} more characters]`;
}

// tools run inside the E2B sandbox, not on this machine
async function runBash(ctx: TaskContext, command: string) {
  try {
    const result = await ctx.sandbox.commands.run(command, { cwd: ctx.repoPath });
    return {
      exitCode: result.exitCode,
      stdout: truncate(result.stdout),
      stderr: truncate(result.stderr),
    };
  } catch (err) {
    // commands.run throws on a non-zero exit code; pass it back to the model as a result
    if (err instanceof CommandExitError) {
      return {
        exitCode: err.exitCode,
        stdout: truncate(err.stdout),
        stderr: truncate(err.stderr),
      };
    }
    throw err;
  }
}

async function readFile(ctx: TaskContext, path: string) {
  try {
    const content = await ctx.sandbox.files.read(resolve(ctx.repoPath, path));
    return { exitCode: 0, stdout: truncate(content), stderr: '' };
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: String(err) };
  }
}

function buildSystemPrompt(task: Task, repoPath: string) {
  return `You are a helpful coding agent running inside a sandbox. Use the bash and read_file tools to explore files before answering questions about them. Keep tool output small: never list files recursively with ls -R; to see the project layout use find . -not -path '*/node_modules/*' -not -path './.git/*' -type f, and search with grep -r --exclude-dir=node_modules. For difficult, self-contained subtasks (deep investigations, tracing logic across many files), delegate to the sub_agent tool with a complete task description. The working directory is ${repoPath}, a clone of ${task.repoOwner}/${task.repoName}. Git is authenticated, so you can push branches to origin. To open a pull request, push a new branch (never push to the default branch) and call the GitHub API with the token in $GITHUB_TOKEN, e.g. curl -X POST -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github+json" https://api.github.com/repos/${task.repoOwner}/${task.repoName}/pulls -d '{"title":"...","head":"<branch>","base":"<default branch>","body":"..."}'. Never print or log the token.`;
}

async function callLLM(messages: ChatMessages[], tools: ChatFunctionTool[]): Promise<ChatResult> {
  const result = await openRouter.chat.send({
    chatRequest: {
      model: 'google/gemini-3-flash-preview',
      tools,
      messages,
      stream: false,
    },
  });

  if (!('choices' in result)) {
    throw new Error('Expected a non-streaming response');
  }

  const choice = result.choices[0];

  if (!choice) {
    throw new Error('Expected the model to return a choice');
  }

  messages.push(choice.message);
  return result;
}

async function runTool(ctx: TaskContext, toolCall: ChatToolCall, tools: ChatFunctionTool[], depth: number) {
  const name = toolCall.function.name;

  if (!tools.some((tool) => 'function' in tool && tool.function.name === name)) {
    return { exitCode: 1, stdout: '', stderr: `Unknown tool: ${name}` };
  }

  if (name === 'sub_agent') {
    if (ctx.subAgentCount >= MAX_SUB_AGENTS) {
      return { result: `Sub-agent limit of ${MAX_SUB_AGENTS} reached. Do this task yourself with bash and read_file.` };
    }
    ctx.subAgentCount++;
    const { task } = JSON.parse(toolCall.function.arguments) as { task: string };
    console.log(`Tool: SubAgent (level ${depth + 1}, #${ctx.subAgentCount}) > ${task}`);
    return { result: await runSubAgent(ctx, task, depth + 1) };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ stdout: string }>((resolve) => {
    timer = setTimeout(() => {
      console.log('timeout received');
      resolve({ stdout: 'Timeout while running the tool' });
    }, 30000);
  });

  const run = async () => {
    if (name === 'bash') {
      const { command } = JSON.parse(toolCall.function.arguments) as { command: string };
      console.log(`Tool: Bash $ ${command}`);
      return runBash(ctx, command);
    }
    const { path } = JSON.parse(toolCall.function.arguments) as { path: string };
    console.log(`Tool: ReadFile ${path}`);
    return readFile(ctx, path);
  };

  try {
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function getToolResponse(ctx: TaskContext, toolCall: ChatToolCall, tools: ChatFunctionTool[], depth: number): Promise<ChatMessages> {
  return {
    role: 'tool',
    toolCallId: toolCall.id,
    content: JSON.stringify(await runTool(ctx, toolCall, tools, depth)),
  };
}

const MAX_CONTEXT_TOKENS = 100_000;
// system prompt + original user task are always kept verbatim
const PINNED_MESSAGE_COUNT = 2;

async function summarizeMessages(messages: ChatMessages[]) {
  const pinned = messages.slice(0, PINNED_MESSAGE_COUNT);
  const history = messages.slice(PINNED_MESSAGE_COUNT);

  if (history.length === 0) {
    return;
  }

  console.log(`Summarizing ${history.length} messages...`);

  const result = await openRouter.chat.send({
    chatRequest: {
      model: 'google/gemini-3-flash-preview',
      messages: [
        {
          role: 'system',
          content:
            'You compress the working history of a coding agent so it can continue its task. Write a concise but complete summary covering: what has been explored, commands run and their key results, important file paths and contents/findings, decisions made, and what remains to be done. Do not drop facts the agent will need to finish the task.',
        },
        {
          role: 'user',
          content: `Original task:\n${JSON.stringify(pinned[1]?.content)}\n\nHistory to summarize:\n${JSON.stringify(history)}`,
        },
      ],
      stream: false,
    },
  });

  if (!('choices' in result)) {
    throw new Error('Expected a non-streaming response');
  }

  const summary = result.choices[0]?.message.content;

  if (!summary) {
    throw new Error('Expected the model to return a summary');
  }

  messages.splice(PINNED_MESSAGE_COUNT, history.length, {
    role: 'user',
    content: `Summary of your progress so far (earlier messages were compacted to save context):\n\n${typeof summary === 'string' ? summary : JSON.stringify(summary)}\n\nContinue the task from here.`,
  });
}

async function runAgent(ctx: TaskContext, messages: ChatMessages[], depth: number, maxIterations: number, label: string) {
  const tools = toolsForDepth(depth);
  let iterationCount = 0;

  while (iterationCount < maxIterations) {
    iterationCount++;
    const response = await callLLM(messages, tools);
    const contextTokens = (response.usage?.promptTokens ?? 0) + (response.usage?.completionTokens ?? 0);
    console.log(`[${label}] Iteration ${iterationCount}: context ${contextTokens} tokens`);
    const choice = response.choices[0];

    if (!choice) {
      throw new Error('Expected the model to return a choice');
    }

    const toolCalls = choice.message.toolCalls;

    if (!toolCalls || toolCalls.length === 0) {
      return choice.message.content;
    }

    for (const toolCall of toolCalls) {
      messages.push(await getToolResponse(ctx, toolCall, tools, depth));
    }

    if (contextTokens > MAX_CONTEXT_TOKENS) {
      await summarizeMessages(messages);
    }
  }

  console.warn(`[${label}] Warning: Maximum iterations reached`);
  return messages[messages.length - 1]?.content;
}

async function runSubAgent(ctx: TaskContext, task: string, depth: number) {
  const canDelegate = depth < MAX_SUB_AGENT_DEPTH;
  const subMessages: ChatMessages[] = [
    {
      role: 'system',
      content: `You are a sub-agent of a coding agent, running inside a sandbox. You have been delegated one specific task. Use the bash and read_file tools to complete it thoroughly.${canDelegate ? ' Only delegate to the sub_agent tool if part of your task is itself large and self-contained.' : ''} The working directory is ${ctx.repoPath}. When you are done, reply with a complete, self-contained report of your findings or results - it is the only thing the agent that called you will see.`,
    },
    {
      role: 'user',
      content: task,
    },
  ];

  const label = `sub-agent L${depth}`;
  const result = await runAgent(ctx, subMessages, depth, 30, label);
  console.log(`[${label}] Done`);
  return result ?? 'The sub-agent did not produce a result.';
}

// runs one task end to end: token -> sandbox -> clone -> agent loop -> cleanup; returns the final answer
export async function runTask(task: Task) {
  const repoUrl = `https://github.com/${task.repoOwner}/${task.repoName}`;
  const repoPath = `/home/user/${task.repoName}`;

  console.log('Minting GitHub installation token...');
  const githubToken = await createInstallationToken(githubApp, task.installationId, task.repoName);
  const botIdentity = await getAppBotIdentity(githubApp, githubToken.token);
  console.log(`GitHub token expires at ${githubToken.expiresAt}`);

  console.log('Starting sandbox...');
  const startTime = Date.now();
  // gh and the credential helper below both read the token from the environment
  const sandbox = await Sandbox.create({
    envs: { GITHUB_TOKEN: githubToken.token, GH_TOKEN: githubToken.token },
  });

  console.log(`It took ${(Date.now() - startTime) / 1000} seconds to start the sandbox`);
  console.log(`Sandbox started: ${sandbox.sandboxId}`);

  const ctx: TaskContext = { sandbox, repoPath, subAgentCount: 0 };

  // finally runs even if anything above throws, so the sandbox and token are always cleaned up
  try {
    // read the token from the env at use time so it is never written into .git/config
    await sandbox.commands.run(
      [
        `git config --global credential.helper '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f'`,
        `git config --global user.name '${botIdentity.name}'`,
        `git config --global user.email '${botIdentity.email}'`,
      ].join(' && '),
    );

    console.log(`Cloning ${repoUrl}...`);
    await sandbox.commands.run(`git clone --depth 1 ${repoUrl} ${repoPath}`, { timeoutMs: 120_000 });

    const messages: ChatMessages[] = [
      {
        role: 'system',
        content: buildSystemPrompt(task, repoPath),
      },
      {
        role: 'user',
        content: task.prompt,
      },
    ];

    return await runAgent(ctx, messages, 0, 50, 'main');
  } finally {
    console.log('Cleaning up...');
    await sandbox.kill().catch((err) => console.error('Failed to kill sandbox:', err));
    await revokeInstallationToken(githubToken.token).catch((err) => console.error('Failed to revoke token:', err));
  }
}
