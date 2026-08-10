import { chromium } from 'playwright';
import { execSync } from 'child_process';

const BASE = process.env.OTT_BASE || (() => {
  try {
    const ip = execSync(
      "kubectl get ingress ott-o11y-ingress -o jsonpath='{.status.loadBalancer.ingress[0].ip}'"
    ).toString().trim();
    return `http://${ip}`;
  } catch {
    return 'http://localhost:8080'; // fallback if kubectl unavailable
  }
})();
console.log(`[bots] targeting ${BASE}`);

const TITLES = [
  '/m/awWEFyPu/big-buck-bunny?r=dGSUzs9o&play=1&chaos=manifest',
  '/m/gZcSEpbE/caminandes-1-llama-drama?r=dGSUzs9o&play=1',
  '/m/kC0Yo0sO/caminandes-2-gran-dillama?r=IHBjjkSN&play=1',
  '/m/VU3m67Zt/caminandes-3-llamigos?r=IHBjjkSN&play=1',
  '/m/abwnfl2y/sintel?r=IHBjjkSN&play=1',
];
const SESSIONS = 15;

const RUN_MINUTES = 20;  // how long the whole run lasts

async function runViewer(i) {
  const deadline = Date.now() + RUN_MINUTES * 60 * 1000;
  while (Date.now() < deadline) {
    const browser = await chromium.launch({
      channel: 'chrome',
      args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    });
    const page = await browser.newPage();
    const url = BASE + TITLES[Math.floor(Math.random() * TITLES.length)];
    console.log(`[viewer ${i}] ${url}`);
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout((45 + Math.random() * 105) * 1000); // watch 45–150s
    } catch (e) {
      console.log(`[viewer ${i}] error: ${e.message}`);
    } finally {
      await browser.close();
    }
  }
  console.log(`[viewer ${i}] finished run`);
}

const jobs = [];
for (let i = 0; i < SESSIONS; i++) {
  jobs.push(runViewer(i));
  await new Promise((r) => setTimeout(r, 5000)); // stagger starts
}
await Promise.all(jobs);
console.log('done');
