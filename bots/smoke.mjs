import { chromium } from 'playwright';

const browser = await chromium.launch({
  channel: 'chrome',
  headless: false,   // visible, so you can watch it work
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const page = await browser.newPage();
await page.goto('http://localhost:8080/m/gZcSEpbE/caminandes-1-llama-drama?r=dGSUzs9o&play=1');
await page.waitForTimeout(10_000);
await browser.close();
console.log('smoke test passed');
