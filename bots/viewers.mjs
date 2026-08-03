m/awWEFyPu/big-buck-bunny?r=IHBjjkSN&play=1&chaos=manifestimport { chromium } from 'playwright';

const BASE = 'http://136.68.110.125';
// paste your real media URLs here, with ?play=1
const TITLES = [
  '/m/gZcSEpbE/caminandes-1-llama-drama?r=dGSUzs9o&play=1',
  '/m/kC0Yo0sO/caminandes-2-gran-dillama?r=IHBjjkSN&play=1',
  '/m/VU3m67Zt/caminandes-3-llamigos?r=IHBjjkSN&play=1',
  'm/awWEFyPu/big-buck-bunny?r=IHBjjkSN&play=1&chaos=manifest',
  '/m/abwnfl2y/sintel?r=IHBjjkSN&play=1',
];
const SESSIONS = 5;

async function runViewer(i) {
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

const jobs = [];
for (let i = 0; i < SESSIONS; i++) {
  jobs.push(runViewer(i));
  await new Promise((r) => setTimeout(r, 5000)); // stagger starts
}
await Promise.all(jobs);
console.log('done');
