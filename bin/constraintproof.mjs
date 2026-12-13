#!/usr/bin/env node
// bin 入口：只做一件事 —— 把 argv 交给 run()。所有逻辑在 src/cli.mjs。
import { run } from '../src/cli.mjs';

run(process.argv.slice(2));
