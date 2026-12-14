import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import JSZip from 'jszip';
import multer from 'multer';

dotenv.config();

interface StoredGame {
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  apkFilename: string;
  apkOriginalName: string;
  apkSizeBytes: number;
  coverFilename: string | null;
  downloads: number;
  createdAt: string;
  updatedAt: string;
}

interface PublicGameDTO {
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  apkOriginalName: string;
  apkSizeBytes: number;
  hasCover: boolean;
  coverUrl: string | null;
  downloadUrl: string;
  downloads: number;
  createdAt: string;
  updatedAt: string;
}

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const APKS_DIR = path.resolve(DATA_DIR, 'apks');
const COVERS_DIR = path.resolve(DATA_DIR, 'covers');
const DB_FILE = path.resolve(DATA_DIR, 'games.json');

const MAX_APK_BYTES = 1024 * 1024 * 1024; // 1 GB
const MAX_COVER_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const ALLOWED_IMAGE_MIMES = new Map<string, string>([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/webp', '.webp'],
]);

function ensureStorageReady(): void {
  fs.mkdirSync(APKS_DIR, { recursive: true });
  fs.mkdirSync(COVERS_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, '[]', 'utf8');
  }
}

ensureStorageReady();

function resolveSafePath(baseDir: string, filename: string | null | undefined): string | null {
  if (!filename) return null;
  const base = path.resolve(baseDir);
  const cleanName = path.basename(filename);
  if (!cleanName || cleanName === '.' || cleanName === '..') {
    return null;
  }
  const target = path.resolve(base, cleanName);
  if (!target.startsWith(base + path.sep)) {
    return null;
  }
  return target;
}

async function safeUnlink(baseDir: string, filename: string | null | undefined): Promise<void> {
  const target = resolveSafePath(baseDir, filename);
  if (!target) return;
  try {
    await fs.promises.unlink(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error('Failed to remove file:', target, err);
    }
  }
}

let writeQueue: Promise<unknown> = Promise.resolve();

function withDbLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => undefined);
  return next;
}

async function readGamesFromDisk(): Promise<StoredGame[]> {
  try {
    const raw = await fs.promises.readFile(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredGame[]) : [];
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

async function writeGamesToDisk(games: StoredGame[]): Promise<void> {
  const tmpFile = `${DB_FILE}.${crypto.randomUUID()}.tmp`;
  await fs.promises.writeFile(tmpFile, JSON.stringify(games, null, 2), 'utf8');
  await fs.promises.rename(tmpFile, DB_FILE);
}

function toPublicDTO(game: StoredGame): PublicGameDTO {
  return {
    id: game.id,
    name: game.name,
    version: game.version,
    description: game.description,
    category: game.category,
    apkOriginalName: game.apkOriginalName,
    apkSizeBytes: game.apkSizeBytes,
    hasCover: Boolean(game.coverFilename),
    coverUrl: game.coverFilename
      ? `/api/games/${encodeURIComponent(game.id)}/cover?v=${encodeURIComponent(game.updatedAt)}`
      : null,
    downloadUrl: `/api/games/${encodeURIComponent(game.id)}/download`,
    downloads: game.downloads,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
  };
}

function sanitizeDownloadFilename(originalName: string, fallbackName: string): string {
  const base = path.basename(originalName || fallbackName).replace(/["\r\n\\/:*?<>|]+/g, '_').trim();
  const clean = base || 'game.apk';
  return clean.toLowerCase().endsWith('.apk') ? clean : `${clean}.apk`;
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

const storage = multer.diskStorage({
  destination: (_req, file, cb) => {
    if (file.fieldname === 'apkFile') {
      cb(null, APKS_DIR);
    } else if (file.fieldname === 'coverImage') {
      cb(null, COVERS_DIR);
    } else {
      cb(new Error('Campo de arquivo não suportado.'), DATA_DIR);
    }
  },
  filename: (_req, file, cb) => {
    if (file.fieldname === 'apkFile') {
      cb(null, `${crypto.randomUUID()}.apk`);
      return;
    }
    if (file.fieldname === 'coverImage') {
      const extFromName = path.extname(file.originalname || '').toLowerCase();
      const extFromMime = ALLOWED_IMAGE_MIMES.get(file.mimetype.toLowerCase()) || '.png';
      const safeExt = ALLOWED_IMAGE_EXTS.has(extFromName) ? extFromName : extFromMime;
      cb(null, `${crypto.randomUUID()}${safeExt}`);
      return;
    }
    cb(new Error('Campo de arquivo inválido.'), `${crypto.randomUUID()}.bin`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_APK_BYTES,
    files: 2,
    fields: 10,
  },
  fileFilter: (_req, file, cb) => {
    if (file.fieldname === 'apkFile') {
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (ext !== '.apk') {
        cb(new Error('O arquivo selecionado precisa ter a extensão .apk.'));
        return;
      }
      cb(null, true);
      return;
    }

    if (file.fieldname === 'coverImage') {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const mime = (file.mimetype || '').toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext) && !ALLOWED_IMAGE_MIMES.has(mime)) {
        cb(new Error('A imagem de capa deve ser PNG, JPG ou WEBP.'));
        return;
      }
      cb(null, true);
      return;
    }

    cb(new Error('Campo de upload desconhecido.'));
  },
});

const uploadFields = upload.fields([
  { name: 'apkFile', maxCount: 1 },
  { name: 'coverImage', maxCount: 1 },
]);

type UploadedFilesMap = {
  apkFile?: Express.Multer.File[];
  coverImage?: Express.Multer.File[];
};

async function cleanupUploadedFiles(files: UploadedFilesMap | undefined): Promise<void> {
  if (!files) return;
  const apk = files.apkFile?.[0];
  const cover = files.coverImage?.[0];
  if (apk) await safeUnlink(APKS_DIR, apk.filename);
  if (cover) await safeUnlink(COVERS_DIR, cover.filename);
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // List all games with optional search and category filter
  app.get('/api/games', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';

      const games = await readGamesFromDisk();
      const filtered = games
        .filter((game) => {
          const matchesCategory = !category || category === 'Todas' || game.category === category;
          if (!matchesCategory) return false;
          if (!query) return true;
          return (
            game.name.toLowerCase().includes(query) ||
            game.category.toLowerCase().includes(query) ||
            game.version.toLowerCase().includes(query) ||
            game.description.toLowerCase().includes(query)
          );
        })
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      res.json({ games: filtered.map(toPublicDTO) });
    } catch (err) {
      next(err);
    }
  });

  // Get single game by ID
  app.get('/api/games/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const games = await readGamesFromDisk();
      const game = games.find((g) => g.id === req.params.id);
      if (!game) {
        res.status(404).json({ error: 'Jogo não encontrado.' });
        return;
      }
      res.json({ game: toPublicDTO(game) });
    } catch (err) {
      next(err);
    }
  });

  // Publish a new APK game
  app.post('/api/games', uploadFields, async (req: Request, res: Response, next: NextFunction) => {
    const files = req.files as UploadedFilesMap | undefined;
    const apkFile = files?.apkFile?.[0];
    const coverFile = files?.coverImage?.[0];

    try {
      const name = sanitizeText(req.body?.name, 120);
      const version = sanitizeText(req.body?.version, 40);
      const category = sanitizeText(req.body?.category, 50);
      const description = sanitizeText(req.body?.description, 2000);

      if (!name) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'Informe o nome do jogo.' });
        return;
      }
      if (!version) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'Informe a versão do APK.' });
        return;
      }
      if (!category) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'Selecione a categoria do jogo.' });
        return;
      }
      if (!apkFile) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'Selecione um arquivo .apk do seu dispositivo.' });
        return;
      }
      if (coverFile && coverFile.size > MAX_COVER_BYTES) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'A imagem de capa deve ter no máximo 10 MB.' });
        return;
      }

      const now = new Date().toISOString();
      const created: StoredGame = {
        id: crypto.randomUUID(),
        name,
        version,
        description,
        category,
        apkFilename: apkFile.filename,
        apkOriginalName: sanitizeDownloadFilename(apkFile.originalname, `${name}-${version}.apk`),
        apkSizeBytes: apkFile.size,
        coverFilename: coverFile ? coverFile.filename : null,
        downloads: 0,
        createdAt: now,
        updatedAt: now,
      };

      await withDbLock(async () => {
        const games = await readGamesFromDisk();
        games.push(created);
        await writeGamesToDisk(games);
      });

      res.status(201).json({ game: toPublicDTO(created) });
    } catch (err) {
      await cleanupUploadedFiles(files);
      next(err);
    }
  });

  // Update an existing game (metadata and/or replace APK/cover)
  app.put('/api/games/:id', uploadFields, async (req: Request, res: Response, next: NextFunction) => {
    const files = req.files as UploadedFilesMap | undefined;
    const newApkFile = files?.apkFile?.[0];
    const newCoverFile = files?.coverImage?.[0];

    try {
      const name = sanitizeText(req.body?.name, 120);
      const version = sanitizeText(req.body?.version, 40);
      const category = sanitizeText(req.body?.category, 50);
      const description = sanitizeText(req.body?.description, 2000);
      const removeCover = req.body?.removeCover === 'true';

      if (!name || !version || !category) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'Nome, versão e categoria são obrigatórios.' });
        return;
      }
      if (newCoverFile && newCoverFile.size > MAX_COVER_BYTES) {
        await cleanupUploadedFiles(files);
        res.status(400).json({ error: 'A imagem de capa deve ter no máximo 10 MB.' });
        return;
      }

      let oldApkToDelete: string | null = null;
      let oldCoverToDelete: string | null = null;
      let updatedGame: StoredGame | null = null;

      await withDbLock(async () => {
        const games = await readGamesFromDisk();
        const index = games.findIndex((g) => g.id === req.params.id);
        if (index === -1) {
          return;
        }

        const existing = games[index];
        let nextApkFilename = existing.apkFilename;
        let nextApkOriginalName = existing.apkOriginalName;
        let nextApkSizeBytes = existing.apkSizeBytes;

        if (newApkFile) {
          oldApkToDelete = existing.apkFilename;
          nextApkFilename = newApkFile.filename;
          nextApkOriginalName = sanitizeDownloadFilename(newApkFile.originalname, `${name}-${version}.apk`);
          nextApkSizeBytes = newApkFile.size;
        }

        let nextCoverFilename = existing.coverFilename;
        if (newCoverFile) {
          if (existing.coverFilename) {
            oldCoverToDelete = existing.coverFilename;
          }
          nextCoverFilename = newCoverFile.filename;
        } else if (removeCover && existing.coverFilename) {
          oldCoverToDelete = existing.coverFilename;
          nextCoverFilename = null;
        }

        updatedGame = {
          ...existing,
          name,
          version,
          category,
          description,
          apkFilename: nextApkFilename,
          apkOriginalName: nextApkOriginalName,
          apkSizeBytes: nextApkSizeBytes,
          coverFilename: nextCoverFilename,
          updatedAt: new Date().toISOString(),
        };

        games[index] = updatedGame;
        await writeGamesToDisk(games);
      });

      if (!updatedGame) {
        await cleanupUploadedFiles(files);
        res.status(404).json({ error: 'Jogo não encontrado.' });
        return;
      }

      if (oldApkToDelete) await safeUnlink(APKS_DIR, oldApkToDelete);
      if (oldCoverToDelete) await safeUnlink(COVERS_DIR, oldCoverToDelete);

      res.json({ game: toPublicDTO(updatedGame) });
    } catch (err) {
      await cleanupUploadedFiles(files);
      next(err);
    }
  });

  // Delete a game and its stored files
  app.delete('/api/games/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      let deletedGame: StoredGame | null = null;

      await withDbLock(async () => {
        const games = await readGamesFromDisk();
        const index = games.findIndex((g) => g.id === req.params.id);
        if (index === -1) return;
        deletedGame = games[index];
        games.splice(index, 1);
        await writeGamesToDisk(games);
      });

      if (!deletedGame) {
        res.status(404).json({ error: 'Jogo não encontrado.' });
        return;
      }

      const removed: StoredGame = deletedGame;
      await safeUnlink(APKS_DIR, removed.apkFilename);
      if (removed.coverFilename) {
        await safeUnlink(COVERS_DIR, removed.coverFilename);
      }

      res.json({ deleted: true, id: removed.id });
    } catch (err) {
      next(err);
    }
  });

  // Serve optional cover image safely
  app.get('/api/games/:id/cover', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const games = await readGamesFromDisk();
      const game = games.find((g) => g.id === req.params.id);
      if (!game || !game.coverFilename) {
        res.status(404).end();
        return;
      }

      const coverPath = resolveSafePath(COVERS_DIR, game.coverFilename);
      if (!coverPath || !fs.existsSync(coverPath)) {
        res.status(404).end();
        return;
      }

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.sendFile(coverPath);
    } catch (err) {
      next(err);
    }
  });

  // Stream APK download
  app.get('/api/games/:id/download', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const games = await readGamesFromDisk();
      const game = games.find((g) => g.id === req.params.id);
      if (!game) {
        res.status(404).json({ error: 'APK não encontrado.' });
        return;
      }

      const apkPath = resolveSafePath(APKS_DIR, game.apkFilename);
      if (!apkPath || !fs.existsSync(apkPath)) {
        res.status(404).json({ error: 'Arquivo APK não encontrado no servidor.' });
        return;
      }

      const rangeHeader = req.headers.range;
      const shouldCount = req.method === 'GET' && (!rangeHeader || rangeHeader.startsWith('bytes=0-'));
      if (shouldCount) {
        void withDbLock(async () => {
          const current = await readGamesFromDisk();
          const idx = current.findIndex((g) => g.id === game.id);
          if (idx !== -1) {
            current[idx].downloads = (current[idx].downloads || 0) + 1;
            await writeGamesToDisk(current);
          }
        }).catch((err) => console.error('Failed to increment download count:', err));
      }

      const safeFilename = sanitizeDownloadFilename(game.apkOriginalName, `${game.name}-${game.version}.apk`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.download(apkPath, safeFilename);
    } catch (err) {
      next(err);
    }
  });

  // Export complete project source code as a ZIP archive (no secrets, no node_modules, no runtime data)
  app.get('/api/export', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const rootDir = path.resolve(process.cwd());
      const zip = new JSZip();

      const rootAllowlist = [
        '.env.example',
        '.gitignore',
        'index.html',
        'metadata.json',
        'package.json',
        'server.ts',
        'tsconfig.json',
        'vite.config.ts',
      ];

      for (const fileName of rootAllowlist) {
        const fullPath = path.resolve(rootDir, fileName);
        if (!fullPath.startsWith(rootDir + path.sep)) continue;
        try {
          const stat = await fs.promises.lstat(fullPath);
          if (stat.isFile() && !stat.isSymbolicLink()) {
            const content = await fs.promises.readFile(fullPath);
            zip.file(fileName, content, { unixPermissions: '644' });
          }
        } catch {
          // Skip missing optional root files
        }
      }

      const srcDir = path.resolve(rootDir, 'src');
      const addDirRecursive = async (dirPath: string, zipPrefix: string): Promise<void> => {
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const fullEntry = path.resolve(dirPath, entry.name);
          if (!fullEntry.startsWith(srcDir + path.sep)) continue;
          const relZipPath = `${zipPrefix}/${entry.name}`;
          if (entry.isDirectory()) {
            await addDirRecursive(fullEntry, relZipPath);
          } else if (entry.isFile()) {
            const content = await fs.promises.readFile(fullEntry);
            zip.file(relZipPath, content, { unixPermissions: '644' });
          }
        }
      };

      if (fs.existsSync(srcDir)) {
        await addDirRecursive(srcDir, 'src');
      }

      const zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        platform: 'UNIX',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.status(200);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="apkflash-projeto.zip"');
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(zipBuffer);
    } catch (err) {
      next(err);
    }
  });

  // JSON error handler for Multer & API routes
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'O arquivo enviado ultrapassa o limite máximo permitido (1 GB).' });
        return;
      }
      res.status(400).json({ error: `Erro no envio do arquivo: ${err.message}` });
      return;
    }
    const message = err instanceof Error ? err.message : 'Erro interno do servidor.';
    res.status(400).json({ error: message });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`APKFlash server listening on http://0.0.0.0:${PORT}`);
  });
  server.requestTimeout = 10 * 60 * 1000; // 10 minutes for large APK uploads
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
