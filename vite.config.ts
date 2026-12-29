import os from 'node:os';
import { defineConfig, type Plugin } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

interface LanEntry {
  iface: string;
  address: string;
  url: string;
  priority: number;
}

function getLanEntries(protocol: 'http' | 'https', port: number): LanEntry[] {
  const nets = os.networkInterfaces();
  const entries: LanEntry[] = [];

  for (const [iface, list] of Object.entries(nets)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;

      // Prioritize real Wi-Fi/Ethernet interfaces over Docker/virtual bridges
      let priority = 2;
      if (/^(wl|wifi|wlan|en0)/i.test(iface)) priority = 0;
      else if (/^(en|eth)/i.test(iface)) priority = 1;
      else if (/^(br-|docker|veth|virbr|tun|tap)/i.test(iface)) priority = 5;

      entries.push({
        iface,
        address: info.address,
        url: `${protocol}://${info.address}:${port}/`,
        priority,
      });
    }
  }

  entries.sort((a, b) => a.priority - b.priority || a.iface.localeCompare(b.iface));
  return entries;
}

function mobileQrInfoPlugin(): Plugin {
  return {
    name: 'air-strings-mobile-info',
    configureServer(server) {
      server.middlewares.use('/__mobile-info', (_req, res) => {
        const addr = server.httpServer?.address();
        const port = typeof addr === 'object' && addr ? addr.port : 5173;
        const isHttps = Boolean(server.config.server.https);
        const protocol: 'http' | 'https' = isHttps ? 'https' : 'http';
        const entries = getLanEntries(protocol, port);

        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(
          JSON.stringify({
            isHttps,
            port,
            primaryUrl: entries[0]?.url ?? null,
            entries,
          })
        );
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [basicSsl(), mobileQrInfoPlugin()],
  server: {
    host: true,
    port: 5173,
    open: false,
  },
  build: {
    target: 'es2022',
  },
});
