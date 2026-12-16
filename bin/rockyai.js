#!/usr/bin/env node
import { run } from '../lib/cli.js';

process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

run(process.argv.slice(2)).catch((error) => {
  const message = error?.message || String(error);
  process.stderr.write(`\n✖ ${message}\n`);
  if (process.env.ROCKYAI_DEBUG === '1' && error?.stack) process.stderr.write(`${error.stack}\n`);
  process.exitCode = error?.exitCode || 1;
});
