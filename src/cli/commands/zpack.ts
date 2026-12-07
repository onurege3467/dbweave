import { ZPackAdapter } from '../../adapters/zpack';
import { Command } from 'commander';
import { color as chalk } from '../utils/term';
import { status as ora } from '../utils/term';
import fs from 'fs';
import { formatBytes } from '../utils/config';

export const zpackCommand = new Command().name('zpack');

zpackCommand
  .command('vacuum')
  .description('Compact a ZPack binary file to save disk space')
  .argument('<file>', 'ZPack file path (stop every process that writes to it first)')
  .option('-c, --compression', 'deflate the rewritten documents (as with the `compression` config option)')
  .action(async (file, opts: { compression?: boolean }) => {
    const spinner = ora(`Vacuuming ${file}...`).start();
    const startSize = fs.existsSync(file) ? fs.statSync(file).size : 0;

    try {
      if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
      // a writer may still own it: opening would roll its transaction back
      if (fs.existsSync(file + '.tx')) throw new Error(`${file}.tx exists: a transaction is open or was interrupted. Stop every writer, open the database once to recover, then retry`);
      // the file given on the command line, not the one in dbweave.config.json
      const db = new ZPackAdapter({ path: file, compression: !!opts.compression });
      await db.vacuum();
      await db.close();

      const endSize = fs.statSync(file).size;
      const reduction = startSize > 0 ? ((1 - endSize / startSize) * 100) : 0;
      
      spinner.succeed(chalk.green(`✅ Vacuum complete for ${file}`));
      console.log(chalk.gray(`  Original Size: ${formatBytes(startSize)}`));
      console.log(chalk.gray(`  New Size:      ${formatBytes(endSize)}`));
      console.log(chalk.bold.blue(`  Efficiency:    ${reduction.toFixed(1)}% reduction`));
    } catch (error: any) {
      spinner.fail(chalk.red(`❌ Vacuum failed: ${error.message}`));
      process.exit(1);
    }
  });
