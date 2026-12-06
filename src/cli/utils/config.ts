import fs from 'fs';
import path from 'path';
import * as database from '../../index';

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

export function loadConfig(configPath: string): any {
  const absolutePath = path.resolve(process.cwd(), configPath);
  
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`Configuration file not found: ${configPath}`);
  }

  if (absolutePath.endsWith('.json')) {
    return JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
  }
  delete require.cache[require.resolve(absolutePath)];
  const mod = require(absolutePath);
  return mod.default ?? mod.weaveConfig ?? mod;
}

export async function getDatabase(configPath: string): Promise<any> {
  const config = loadConfig(configPath);
  const db = database.createDatabase(config);
  return db;
}
