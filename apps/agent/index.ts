import { runTask } from './runTask';

const { GITHUB_INSTALLATION_ID } = process.env;

if (!GITHUB_INSTALLATION_ID) {
  throw new Error('Set GITHUB_INSTALLATION_ID in apps/agent/.env');
}

// a manual test run; later the worker calls runTask with tasks from the queue
const finalAnswer = await runTask({
  repoOwner: 'Lohitha0607',
  repoName: 'HabitQuest',
  prompt: 'This repo has node_modules folders committed to git, which should not be there. Remove them from git tracking, make sure node_modules is in .gitignore, and open a pull request with the change.',
  installationId: GITHUB_INSTALLATION_ID,
}, async (type, message) => {
  // no database here: events just go to the terminal
  console.log(`[${type}] ${message}`);
});

console.log(finalAnswer);
