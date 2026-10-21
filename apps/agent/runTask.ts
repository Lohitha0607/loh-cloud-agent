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

// what kind of thing happened during a task
export type TaskEventType = 'status' | 'log' | 'tool' | 'answer' | 'error';
// the agent only says what happened; the caller decides where it goes (Postgres + Redis, the console...)
export type EmitEvent = (type: TaskEventType, message: string) => Promise<void>;

// what's needed to continue a task after a crash
export type Checkpoint = {
  messages: ChatMessages[];
  iteration: number;
  // the git branch the agent was on, so the resume lands on the same branch
  branch: string;
  // dollars spent so far, so a resume doesn't reset the cost meter
  spentUsd: number;
};

// a limit was hit: retrying would hit the same wall, so the worker fails the task right away
export class TaskLimitError extends Error {}

export type TaskLimits = {
  // stop after this moment (ms since 1970), counted from the task's first start
  deadline: number;
  // stop once the LLM calls for this task have cost more than this many dollars
  maxCostUsd: number;
};

// the caller decides where checkpoints are stored; runTask only says when to save
export type Checkpointing = {
  // the code is saved to this branch on GitHub, e.g. wip/<task id>
  wipBranch: string;
  // the last save, if this run is a resume
  saved: Checkpoint | null;
  save: (checkpoint: Checkpoint) => Promise<void>;
};

// state that belongs to one running task; passed down so parallel tasks never share a sandbox
type TaskContext = {
  sandbox: Sandbox;
  repoPath: string;
  subAgentCount: number;
  emit: EmitEvent;
  checkpointing?: Checkpointing;
  limits?: TaskLimits;
  // dollars spent on LLM calls so far (main agent + sub-agents + summaries)
  spentUsd: number;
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
        'Reads one or more files and returns their contents',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'One or more file paths. Read several related files in one call.',
          },
        },
        required: ['paths'],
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

// reads all the files at the same time; one bad path doesn't fail the others
async function readFiles(ctx: TaskContext, paths: string[]) {
  const parts = await Promise.all(paths.map(async (path) => {
    try {
      return `=== ${path} ===\n${await ctx.sandbox.files.read(resolve(ctx.repoPath, path))}`;
    } catch (err) {
      return `=== ${path} ===\nError: ${String(err)}`;
    }
  }));
  return { exitCode: 0, stdout: truncate(parts.join('\n\n')), stderr: '' };
}

function buildSystemPrompt(task: Task, repoPath: string) {
  return `You are a helpful coding agent running inside a sandbox. Use the bash and read_file tools to explore files before answering questions about them. Keep tool output small: never list files recursively with ls -R; to see the project layout use find . -not -path '*/node_modules/*' -not -path './.git/*' -type f, and search with grep -r --exclude-dir=node_modules. For difficult, self-contained subtasks (deep investigations, tracing logic across many files), delegate to the sub_agent tool with a complete task description. Read several files in one read_file call, and call several tools in one turn when they don't depend on each other: every turn re-sends the whole conversation, so fewer turns cost less. The working directory is ${repoPath}, a clone of ${task.repoOwner}/${task.repoName}. Git is authenticated, so you can push branches to origin. To open a pull request, push a new branch (never push to the default branch) and call the GitHub API with the token in $GITHUB_TOKEN, e.g. curl -X POST -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github+json" https://api.github.com/repos/${task.repoOwner}/${task.repoName}/pulls -d '{"title":"...","head":"<branch>","base":"<default branch>","body":"..."}'. Never print or log the token.`;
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
    await ctx.emit('tool', `sub_agent (level ${depth + 1}, #${ctx.subAgentCount}) > ${task}`);
    return { result: await runSubAgent(ctx, task, depth + 1) };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ stdout: string }>((resolve) => {
    timer = setTimeout(() => {
      void ctx.emit('log', `Tool ${name} timed out after 30s`);
      resolve({ stdout: 'Timeout while running the tool' });
    }, 30000);
  });

  const run = async () => {
    if (name === 'bash') {
      const { command } = JSON.parse(toolCall.function.arguments) as { command: string };
      await ctx.emit('tool', `bash $ ${command}`);
      return runBash(ctx, command);
    }
    // a resumed conversation may still use the old single-path form
    const { paths, path } = JSON.parse(toolCall.function.arguments) as { paths?: string[]; path?: string };
    const files = paths ?? (path ? [path] : []);
    await ctx.emit('tool', `read_file ${files.join(', ')}`);
    return readFiles(ctx, files);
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
// compaction (free, reversible) starts here; summarization (lossy) at MAX_CONTEXT_TOKENS is the last resort
const COMPACT_AT_TOKENS = 50_000;
// the most recent tool outputs are kept, since the agent is probably still using them
const KEEP_RECENT_TOOL_OUTPUTS = 10;
const COMPACTED_OUTPUT = '[Old tool output removed to save context. Run the command or read the file again if you need it.]';

// replaces old bash/read_file outputs with a short note and returns how many were removed.
// The tool message itself stays, because every tool call needs an answer with its toolCallId.
// Sub-agent reports are kept: unlike a file, they can't be fetched again.
function compactToolOutputs(messages: ChatMessages[]) {
  // which tool each result belongs to, so sub-agent reports can be skipped
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        toolNames.set(call.id, call.function.name);
      }
    }
  }

  const compactable = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) =>
      message.role === 'tool' &&
      toolNames.get(message.toolCallId) !== 'sub_agent' &&
      message.content !== COMPACTED_OUTPUT);

  const old = compactable.slice(0, -KEEP_RECENT_TOOL_OUTPUTS);
  for (const { message, index } of old) {
    messages[index] = { ...message, content: COMPACTED_OUTPUT };
  }
  return old.length;
}
// system prompt + original user task are always kept verbatim
const PINNED_MESSAGE_COUNT = 2;

// returns what the summary call cost, so it counts toward the task's budget
async function summarizeMessages(messages: ChatMessages[]) {
  const pinned = messages.slice(0, PINNED_MESSAGE_COUNT);
  const history = messages.slice(PINNED_MESSAGE_COUNT);

  if (history.length === 0) {
    return 0;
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
  return result.usage?.cost ?? 0;
}

// CommandExitError's message is only "exit status N"; the real reason is in its stderr
function describeError(err: unknown) {
  if (err instanceof CommandExitError) {
    return `${err.message}: ${err.stderr.trim() || err.stdout.trim()}`;
  }
  return String(err);
}

// the main agent saves a checkpoint every this many iterations
const CHECKPOINT_EVERY = 5;

// pushes the current files (including uncommitted edits) to the wip branch, without touching
// the agent's own branch, commits or staging area; returns the agent's current branch name
async function pushCodeCheckpoint(ctx: TaskContext, wipBranch: string) {
  const result = await ctx.sandbox.commands.run(
    [
      // work on a copy of git's staging area so the agent's real one is left alone
      'cp .git/index /tmp/checkpoint-index',
      'export GIT_INDEX_FILE=/tmp/checkpoint-index',
      'git add -A',
      // snapshot the files as a commit on top of HEAD, without moving any branch
      'commit=$(git commit-tree $(git write-tree) -p HEAD -m "checkpoint")',
      `git push -f -q origin $commit:refs/heads/${wipBranch}`,
      'git rev-parse --abbrev-ref HEAD',
    ].join(' && '),
    { cwd: ctx.repoPath, timeoutMs: 60_000 },
  );
  return result.stdout.trim();
}

async function saveCheckpoint(ctx: TaskContext, messages: ChatMessages[], iteration: number) {
  const { checkpointing } = ctx;

  if (!checkpointing) {
    return;
  }

  try {
    // code first: if saving the messages then fails, the agent just remembers a bit less than its files show.
    // The other order could leave it "remembering" edits that were never saved.
    const branch = await pushCodeCheckpoint(ctx, checkpointing.wipBranch);
    await checkpointing.save({ messages, iteration, branch, spentUsd: ctx.spentUsd });
    await ctx.emit('log', `Checkpoint saved (iteration ${iteration})`);
  } catch (err) {
    // a failed checkpoint must not kill the task; it just keeps going without a fresh save point
    await ctx.emit('log', `Checkpoint failed: ${describeError(err)}`);
  }
}

// checked at the start of every iteration, for the main agent and every sub-agent
function checkLimits(ctx: TaskContext) {
  if (!ctx.limits) {
    return;
  }
  if (Date.now() > ctx.limits.deadline) {
    throw new TaskLimitError('Time limit reached');
  }
  if (ctx.spentUsd > ctx.limits.maxCostUsd) {
    throw new TaskLimitError(`Cost limit reached ($${ctx.spentUsd.toFixed(2)} of $${ctx.limits.maxCostUsd})`);
  }
}

async function runAgent(ctx: TaskContext, messages: ChatMessages[], depth: number, maxIterations: number, label: string, startIteration = 0) {
  const tools = toolsForDepth(depth);
  // a resumed task keeps counting from its checkpoint, so the iteration limit still holds
  let iterationCount = startIteration;

  while (iterationCount < maxIterations) {
    checkLimits(ctx);
    iterationCount++;
    const response = await callLLM(messages, tools);
    const contextTokens = (response.usage?.promptTokens ?? 0) + (response.usage?.completionTokens ?? 0);
    const cachedTokens = response.usage?.promptTokensDetails?.cachedTokens ?? 0;
    const cost = response.usage?.cost ?? 0;
    ctx.spentUsd += cost;
    console.log(`[${label}] Iteration ${iterationCount}: context ${contextTokens} tokens | cached ${cachedTokens} | $${cost.toFixed(4)}`);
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
      // last resort: compaction wasn't enough
      await ctx.emit('log', 'Context is getting long, summarizing...');
      ctx.spentUsd += await summarizeMessages(messages);
    } else if (contextTokens > COMPACT_AT_TOKENS) {
      const removed = compactToolOutputs(messages);
      if (removed > 0) {
        await ctx.emit('log', `Compacted ${removed} old tool outputs`);
      }
    }

    // end of an iteration: every tool call has its result, so this is a clean point to continue from.
    // Only the main agent saves; a crash inside a sub-agent resumes here and the sub-agent runs again.
    if (depth === 0 && iterationCount % CHECKPOINT_EVERY === 0) {
      await saveCheckpoint(ctx, messages, iterationCount);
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
// clones the repo and builds the starting messages: from the last checkpoint if there is one, else fresh
async function prepareRun(ctx: TaskContext, task: Task, repoUrl: string) {
  const { sandbox, repoPath, checkpointing, emit } = ctx;
  const saved = checkpointing?.saved;

  if (checkpointing && saved) {
    await emit('log', `Resuming from checkpoint (iteration ${saved.iteration})...`);
    try {
      // depth 2 = the checkpoint commit and the one under it, so the checkpoint commit can be undone
      await sandbox.commands.run(`git clone --depth 2 --branch ${checkpointing.wipBranch} ${repoUrl} ${repoPath}`, { timeoutMs: 120_000 });
      // turn the checkpoint commit back into staged edits, on the branch the agent was using
      await sandbox.commands.run(`git reset -q --soft HEAD~1 && git checkout -q -B ${saved.branch}`, { cwd: repoPath });

      const messages: ChatMessages[] = [
        ...saved.messages,
        {
          role: 'user',
          content: `You were interrupted (the worker restarted) and resumed from your last checkpoint. Your files are restored and your uncommitted edits are staged. Run git status to see where you are. Your most recent steps may be lost, so check before repeating side effects: before pushing or opening a pull request, check whether the branch or PR already exists (git ls-remote origin, or GET https://api.github.com/repos/${task.repoOwner}/${task.repoName}/pulls?head=${task.repoOwner}:<branch>).`,
        },
      ];
      // old checkpoints have no spentUsd yet
      ctx.spentUsd = saved.spentUsd ?? 0;
      return { messages, startIteration: saved.iteration };
    } catch (err) {
      // e.g. the wip branch was deleted; starting over is better than failing
      await emit('log', `Could not restore checkpoint, starting fresh: ${describeError(err)}`);
      await sandbox.commands.run(`rm -rf ${repoPath}`);
    }
  }

  await emit('log', `Cloning ${repoUrl}...`);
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
  return { messages, startIteration: 0 };
}

export async function runTask(task: Task, emit: EmitEvent, checkpointing?: Checkpointing, limits?: TaskLimits) {
  const repoUrl = `https://github.com/${task.repoOwner}/${task.repoName}`;
  const repoPath = `/home/user/${task.repoName}`;

  await emit('log', 'Minting GitHub installation token...');
  const githubToken = await createInstallationToken(githubApp, task.installationId, task.repoName);
  const botIdentity = await getAppBotIdentity(githubApp, githubToken.token);
  console.log(`GitHub token expires at ${githubToken.expiresAt}`);

  await emit('log', 'Starting sandbox...');
  const startTime = Date.now();
  // gh and the credential helper below both read the token from the environment
  const sandbox = await Sandbox.create({
    envs: { GITHUB_TOKEN: githubToken.token, GH_TOKEN: githubToken.token },
  });

  console.log(`It took ${(Date.now() - startTime) / 1000} seconds to start the sandbox`);
  console.log(`Sandbox started: ${sandbox.sandboxId}`);

  const ctx: TaskContext = { sandbox, repoPath, subAgentCount: 0, emit, checkpointing, limits, spentUsd: 0 };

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

    const { messages, startIteration } = await prepareRun(ctx, task, repoUrl);
    const answer = await runAgent(ctx, messages, 0, 50, 'main', startIteration);

    // a finished task needs no save point
    if (checkpointing) {
      await sandbox.commands
        .run(`git push -q origin --delete ${checkpointing.wipBranch}`, { cwd: repoPath })
        .catch(() => {});
    }

    return answer;
  } finally {
    // shown for failed tasks too, since they cost money as well
    await emit('log', `Task cost $${ctx.spentUsd.toFixed(4)}`);
    console.log('Cleaning up...');
    await sandbox.kill().catch((err) => console.error('Failed to kill sandbox:', err));
    await revokeInstallationToken(githubToken.token).catch((err) => console.error('Failed to revoke token:', err));
  }
}
