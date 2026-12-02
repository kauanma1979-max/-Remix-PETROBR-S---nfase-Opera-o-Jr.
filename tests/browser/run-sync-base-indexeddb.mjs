import { createServer } from 'vite';
import { chromium } from '/usr/local/share/bun-global/node_modules/playwright/index.mjs';

const TEST_PORT = 4181;
const TEST_URL = `http://127.0.0.1:${TEST_PORT}/tests/browser/sync-base-indexeddb.html`;

async function main() {
  const viteServer = await createServer({
    root: process.cwd(),
    configFile: false,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: TEST_PORT,
      strictPort: true,
      hmr: false,
    },
  });

  let browser;
  try {
    await viteServer.listen();
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    const pageErrors = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto(TEST_URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('#btn-run-all');

    // Aciona pela interface real da página
    await page.click('#btn-run-all');
    await page.waitForFunction(
      () => {
        const el = document.getElementById('execution-indicator');
        return el && (el.className.includes('status-done') || el.className.includes('status-error'));
      },
      { timeout: 30000 }
    );

    const report = await page.evaluate(async () => {
      const cleanupBtn = document.getElementById('btn-cleanup-test-db');
      const exportBtn = document.getElementById('btn-export-json');
      const items = Array.from(document.querySelectorAll('.test-card')).map((el) => ({
        id: Number(el.getAttribute('data-test-id')),
        status: el.getAttribute('data-test-status'),
        title: el.querySelector('.test-title')?.textContent || '',
        observed: el.querySelector('.test-observed')?.textContent || '',
        evidence: JSON.parse(el.querySelector('.evidence-pre')?.textContent || '{}'),
      }));

      const totalApproved = document.getElementById('total-approved')?.textContent;
      const totalFailed = document.getElementById('total-failed')?.textContent;
      const totalPending = document.getElementById('total-pending')?.textContent;
      const statusText = document.getElementById('execution-indicator')?.textContent;

      return {
        ui: {
          statusText,
          totalApproved: Number(totalApproved),
          totalFailed: Number(totalFailed),
          totalPending: Number(totalPending),
          exportEnabled: exportBtn instanceof HTMLButtonElement ? !exportBtn.disabled : false,
          cleanupEnabled: cleanupBtn instanceof HTMLButtonElement ? !cleanupBtn.disabled : false,
        },
        items,
      };
    });

    // Verifica limpeza segura do banco de teste SOMENTE após confirmação de término e coleta das evidências
    const databasesAfterCleanup = await page.evaluate(async () => {
      return await window.__cleanupStage05A1TestDb();
    });

    const fullReport = await page.evaluate(() => {
      return {
        origin: window.location.origin,
        userAgent: navigator.userAgent,
        localStorageKeysAfterTest: Object.keys(window.localStorage),
      };
    });

    console.log(
      JSON.stringify(
        {
          ...fullReport,
          databasesAfterCleanup,
          ...report,
          pageErrors,
        },
        null,
        2
      )
    );

    if (
      report.ui.totalFailed > 0 ||
      report.ui.totalPending > 0 ||
      report.ui.totalApproved !== 10 ||
      pageErrors.length > 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) {
      await browser.close();
    }
    await viteServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
