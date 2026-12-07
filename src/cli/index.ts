#!/usr/bin/env node
import { Command } from 'commander';
import { color as chalk } from './utils/term';
import { version } from './version';

import { initCommand } from './commands/init';
import { dbCommand } from './commands/db';
import { cacheCommand } from './commands/cache';
import { migrateCommand, makeMigrationCommand } from './commands/migrate';
import { zpackCommand } from './commands/zpack';
import { replCommand } from './commands/repl';

const program = new Command();

program
  .name('dbweave')
  .description(chalk.cyan('dbweave CLI - one API for many databases'))
  .version(version);

program.addCommand(initCommand);
program.addCommand(dbCommand);
program.addCommand(cacheCommand);
program.addCommand(migrateCommand);
program.addCommand(makeMigrationCommand);
program.addCommand(zpackCommand);
program.addCommand(replCommand);

program.parse();
