import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { Mutex } from 'async-mutex';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';
import type { BrowserContext } from 'playwright';

class Scraper {
  private static browser: any | undefined;
  private static IDLE_KILL_TIMEOUT = 30000;
  private static NAVIGATION_TIMEOUT = 20000;
  private static idleTimeout: NodeJS.Timeout | undefined;
  private static browserMutex = new Mutex();
  private static userCount = 0;

  private static async initBrowser() {
    await this.browserMutex.runExclusive(async () => {
      if (!this.browser) {
        const { chromium } = await import('playwright');
        this.browser = await chromium.launch({
          headless: true,
          channel: 'chromium-headless-shell',
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--disable-blink-features=AutomationControlled',
          ],
        });
      }

      if (this.idleTimeout) clearTimeout(this.idleTimeout);
    });
  }

  private static scheduleIdleKill() {
    if (this.idleTimeout) clearTimeout(this.idleTimeout);

    this.idleTimeout = setTimeout(async () => {
      await this.browserMutex.runExclusive(async () => {
        if (this.browser && this.userCount === 0) {
          {
            await this.browser.close();
            this.browser = undefined;
          }
        }
      });
    }, this.IDLE_KILL_TIMEOUT);
  }

  static async scrape(
    url: string,
  ): Promise<{ content: string; title: string }> {
    await this.initBrowser();

    if (!this.browser) throw new Error('Browser not initialized');

    const context = await this.browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = await context.newPage();

    this.userCount++;

    try {
      if (/\.pdf(?:[?#]|$)/i.test(url)) {
        return await this.scrapePdf(context, url);
      }

      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.NAVIGATION_TIMEOUT,
      });

      await page
        .waitForLoadState('load', { timeout: 5000 })
        .catch(() => undefined);
      await page.waitForTimeout(500);

      const html = await page.content();

      const dom = new JSDOM(html, {
        url,
      });

      const content = new Readability(dom.window.document).parse();

      const title = await page.title();

      return {
        content: `
        # ${title ?? 'No title'} - ${url}
        ${content?.textContent?.trim() ?? 'No content available'}
        `,
        title,
      };
    } catch (err) {
      if (err instanceof Error && /download is starting/i.test(err.message)) {
        try {
          return await this.scrapePdf(context, url);
        } catch (pdfErr) {
          console.log(`PDF extraction failed for ${url}:`, pdfErr);
        }
      }

      console.log(`Error scraping ${url}:`, err);

      return {
        title: 'Failed to scrape',
        content: `# ${url}\n\nError scraping content.`,
      };
    } finally {
      this.userCount--;

      await context.close().catch(() => undefined);

      if (this.userCount === 0) {
        this.scheduleIdleKill();
      }
    }
  }

  private static async scrapePdf(
    context: BrowserContext,
    url: string,
  ): Promise<{ content: string; title: string }> {
    const response = await context.request.get(url, {
      timeout: this.NAVIGATION_TIMEOUT,
    });

    if (!response.ok()) {
      throw new Error(`HTTP ${response.status()}`);
    }

    const contentType = (response.headers()['content-type'] ?? '')
      .toLowerCase();

    if (!contentType.includes('application/pdf')) {
      throw new Error(`Unsupported content type: ${contentType || 'unknown'}`);
    }

    const parser = new PDFParse({
      data: await response.body(),
      CanvasFactory,
    });

    try {
      const { text } = await parser.getText();
      const info = await parser
        .getInfo()
        .then((res) => res.info)
        .catch(() => undefined);

      const trimmed = text?.trim();

      if (!trimmed) {
        throw new Error('No text extracted from PDF');
      }

      let fallbackTitle = url;
      try {
        fallbackTitle = decodeURIComponent(
          (url.split('/').pop() ?? url).split('?')[0],
        );
      } catch {
        fallbackTitle = url;
      }

      const title = info?.Title ?? fallbackTitle;

      return {
        content: `
        # ${title} - ${url}
        ${trimmed}
        `,
        title,
      };
    } finally {
      await parser.destroy().catch(() => undefined);
    }
  }
}

export default Scraper;
