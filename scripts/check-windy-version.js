import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VERSION_FILE_PATH = path.join(__dirname, 'windy-embed-version.json');

async function checkVersion() {
  try {
    console.log('Fetching Windy embed page...');
    const response = await fetch('https://embed.windy.com/embed.html');
    if (!response.ok) {
      throw new Error(`Failed to fetch Windy embed page: ${response.statusText}`);
    }
    const html = await response.text();

    // Parse W variable parameters: W={version:"41.1.0",encodedVersion:"...",assets:"41.1.0.emb.f2a8",target:"embed2",build:"2026-04-14, 10:37"...}
    const versionMatch = html.match(/version:\s*"([^"]+)"/);
    const assetsMatch = html.match(/assets:\s*"([^"]+)"/);
    const buildMatch = html.match(/build:\s*"([^"]+)"/);

    if (!versionMatch || !assetsMatch || !buildMatch) {
      throw new Error('Could not parse Windy version variables from embed.html');
    }

    const onlineVersion = versionMatch[1];
    const onlineAssets = assetsMatch[1];
    const onlineBuild = buildMatch[1];

    console.log(`Online Windy Embed Version: ${onlineVersion}`);
    console.log(`Online Assets Path: ${onlineAssets}`);
    console.log(`Online Build Date: ${onlineBuild}`);

    let currentMetadata = { version: '', assets: '', build: '' };
    if (fs.existsSync(VERSION_FILE_PATH)) {
      currentMetadata = JSON.parse(fs.readFileSync(VERSION_FILE_PATH, 'utf8'));
    }

    const isNewVersion = onlineVersion !== currentMetadata.version || onlineAssets !== currentMetadata.assets;

    if (isNewVersion) {
      const updatedMetadata = {
        version: onlineVersion,
        assets: onlineAssets,
        build: onlineBuild,
      };
      fs.writeFileSync(VERSION_FILE_PATH, JSON.stringify(updatedMetadata, null, 2) + '\n', 'utf8');

      console.log('New version detected, metadata updated.');
      console.log(`Outputs: updated=true, version=${onlineVersion}, assets=${onlineAssets}, build=${onlineBuild}`);
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(
          process.env.GITHUB_OUTPUT,
          `updated=true\nversion=${onlineVersion}\nassets=${onlineAssets}\nprevious_assets=${currentMetadata.assets}\nbuild=${onlineBuild}\n`,
        );
      }
    } else {
      console.log('No updates found. Local Windy embed version is up to date.');
      console.log('Outputs: updated=false');
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `updated=false\n`);
      }
    }
  } catch (error) {
    console.error('Error checking Windy version:', error);
    process.exit(1);
  }
}

checkVersion();
