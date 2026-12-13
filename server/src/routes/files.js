// The scalable upload API. Note: no route here ever receives file bytes.
//
//   POST   /api/files/init               validate + get an upload URL (or multipart info)
//   POST   /api/files/:id/parts/sign     multipart: presigned URLs for some parts
//   GET    /api/files/:id/parts          multipart: parts already in storage (resume)
//   POST   /api/files/:id/complete       confirm upload -> queue for scanning
//   POST   /api/files/:id/abort          cancel an in-progress upload
//   GET    /api/files                    list my files
//   GET    /api/files/:id                one file (poll its status)
//   GET    /api/files/:id/download       short-lived signed download URL (READY only)
//   DELETE /api/files/:id                delete file + bytes
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { HttpError } from '../utils/httpError.js';
import { checkFile, checkQuota, checkRateLimit } from '../services/limits.js';
import {
  initUpload, signParts, listUploadedParts, completeUpload, getOwnedFile,
  toApi, listFiles, getDownloadUrl, deleteFile,
} from '../services/files.js';

const router = Router();
router.use(requireAuth);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('id', (req, _res, next, id) => {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'File not found');
  next();
});

router.post('/init', async (req, res) => {
  const fileName = String(req.body?.fileName ?? '');
  const mimeType = String(req.body?.mimeType ?? '').toLowerCase();
  const size = Number(req.body?.size);
  if (!fileName) throw new HttpError(400, 'fileName is required');

  // Reject early: every check runs BEFORE any URL is issued or byte is stored.
  checkFile({ mimeType, size });             // type + per-type size limit
  await checkQuota(req.user, size);          // per-user storage quota
  await checkRateLimit(req.user.id);         // per-user uploads per hour

  res.status(201).json(await initUpload(req.user, { fileName, mimeType, size }));
});

router.post('/:id/parts/sign', async (req, res) => {
  const file = await getOwnedFile(req.user.id, req.params.id);
  res.json(await signParts(file, req.body?.partNumbers));
});

router.get('/:id/parts', async (req, res) => {
  const file = await getOwnedFile(req.user.id, req.params.id);
  if (file.status !== 'PENDING') return res.json({ status: file.status, parts: [] });
  res.json({
    status: file.status,
    partSize: file.part_size,
    totalParts: file.total_parts,
    parts: await listUploadedParts(file),
  });
});

router.post('/:id/complete', async (req, res) => {
  const file = await getOwnedFile(req.user.id, req.params.id);
  res.json(await completeUpload(file));
});

router.post('/:id/abort', async (req, res) => {
  const file = await getOwnedFile(req.user.id, req.params.id);
  if (file.status !== 'PENDING') throw new HttpError(409, `Cannot abort: file is ${file.status}`);
  await deleteFile(file);
  res.status(204).end();
});

router.get('/', async (req, res) => {
  const page = Number.parseInt(req.query.page, 10) || 1;
  const pageSize = Number.parseInt(req.query.pageSize, 10) || 20;
  res.json(await listFiles(req.user.id, { page, pageSize }));
});

router.get('/:id', async (req, res) => {
  res.json(await toApi(await getOwnedFile(req.user.id, req.params.id)));
});

router.get('/:id/download', async (req, res) => {
  const file = await getOwnedFile(req.user.id, req.params.id);
  res.json(await getDownloadUrl(file));
});

router.delete('/:id', async (req, res) => {
  const file = await getOwnedFile(req.user.id, req.params.id);
  await deleteFile(file);
  res.status(204).end();
});

export default router;
