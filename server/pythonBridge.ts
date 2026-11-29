import { execFile } from 'node:child_process';
import path from 'node:path';

export type PythonReportAction = 'csv' | 'excel' | 'pdf' | 'analytics';

const ALLOWED_ACTIONS = new Set<PythonReportAction>(['csv', 'excel', 'pdf', 'analytics']);

function runPythonCli(action: PythonReportAction, payload: unknown): Promise<Buffer> {
  if (!ALLOWED_ACTIONS.has(action)) {
    return Promise.reject(new Error('Invalid Python report action'));
  }

  const scriptPath = path.resolve(process.cwd(), 'app.py');

  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      [scriptPath, '--cli', '--action', action],
      {
        encoding: 'buffer',
        maxBuffer: 15 * 1024 * 1024,
        timeout: 25_000,
        shell: false,
      },
      (error, stdout, stderr) => {
        if (error) {
          const errText = stderr ? stderr.toString('utf8').slice(0, 300) : error.message;
          return reject(new Error(`Python report generation failed: ${errText}`));
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      }
    );

    if (child.stdin) {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    }
  });
}

/**
 * Invokes either the standalone Python Flask microservice (when PYTHON_SERVICE_URL is set, e.g., on Render)
 * or falls back safely to the local Python script via execFile (no shell interpolation).
 */
export async function generatePythonReport(
  action: PythonReportAction,
  payload: unknown
): Promise<Buffer> {
  const serviceUrl = (process.env.PYTHON_SERVICE_URL || '').trim();
  if (serviceUrl) {
    const base = serviceUrl.startsWith('http://') || serviceUrl.startsWith('https://')
      ? serviceUrl.replace(/\/+$/, '')
      : `http://${serviceUrl.replace(/\/+$/, '')}`;

    const endpointMap: Record<PythonReportAction, string> = {
      csv: '/reports/csv',
      excel: '/reports/excel',
      pdf: '/reports/pdf',
      analytics: '/reports/analytics',
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (process.env.PYTHON_SHARED_SECRET) {
      headers['X-Internal-Secret'] = process.env.PYTHON_SHARED_SECRET;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch(`${base}${endpointMap[action]}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Python service responded with HTTP ${response.status}`);
      }
      const arr = await response.arrayBuffer();
      return Buffer.from(arr);
    } finally {
      clearTimeout(timer);
    }
  }

  return runPythonCli(action, payload);
}
