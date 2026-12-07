import { Command } from 'commander';
import { color as chalk } from '../utils/term';
import fs from 'fs';
import path from 'path';
import { version } from '../version';
import { prompt } from '../utils/term';
import { getInitAnswers, getFilePathPrompts, confirmAction } from '../utils/prompts';

export const initCommand = new Command().name('init');

initCommand
  .description('Initialize dbweave in your project (Interactive)')
  .action(async () => {
    console.log(chalk.bold.blue(`\n🚀 Welcome to dbweave v${version} Setup\n`));

    try {
      const answers = await getInitAnswers();
      const extraPrompts = await getFilePathPrompts(answers.adapter, answers.enableCache, answers.cacheType);
      const extraAnswers = await prompt(extraPrompts);
      const finalAnswers = { ...answers, ...extraAnswers };

      const configObject = buildConfig(finalAnswers);
      const configTemplate = formatConfigTemplate(finalAnswers, configObject);

      fs.writeFileSync(path.join(process.cwd(), 'dbweave.config.json'), configTemplate);
      
      console.log(chalk.green('\n✅ dbweave.config.json created successfully!'));
      
      console.log(chalk.gray('\n📝 Usage example:'));
      console.log(chalk.yellow(`import { createDatabase } from 'dbweave';`));
      console.log(chalk.yellow(`import config from './dbweave.config.json';`));
      console.log(chalk.yellow(`const db = createDatabase(config);`));
    } catch (error: any) {
      console.error(chalk.red(error.message));
      process.exit(1);
    }
  });

function buildConfig(answers: any): string {
  if (['json', 'zpack', 'sqlite', 'toon'].includes(answers.adapter)) {
    return JSON.stringify({
      adapter: answers.adapter,
      config: {
        path: answers.filePath,
        ...(answers.enableCache && {
          cache: {
            type: answers.cacheType || 'memory',
            ...(answers.cacheType === 'memory' && answers.cacheTtl && { ttl: answers.cacheTtl * 1000 })
          }
        })
      }
    }, null, 2);
  }

  const config: any = {
    adapter: answers.adapter,
    config: {
      host: answers.host,
      port: answers.port,
      ...(answers.username && { username: answers.username }),
      ...(answers.password && { password: answers.password }),
      database: answers.database,
      ...(answers.adapter === 'mongodb' && { url: `mongodb://${answers.host}:${answers.port}/${answers.database}` })
    }
  };

  if (answers.enableCache && answers.cacheType) {
    config.config.cache = {
      type: answers.cacheType
    };
    if (answers.cacheType === 'redis') {
      config.config.cache.host = answers.host;
      config.config.cache.port = 6379;
    } else if (answers.cacheTtl) {
      config.config.cache.ttl = answers.cacheTtl * 1000;
    }
  }

  return JSON.stringify(config, null, 2);
}

function formatConfigTemplate(_answers: any, configObject: string): string {
  return configObject + '\n';
}

