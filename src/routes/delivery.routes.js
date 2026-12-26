import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import * as deliveryController from '../controllers/delivery.controller.js';
import { validate } from '../middlewares/validate.middleware.js';
import { createDeliverySchema } from '../validators/delivery.validator.js';
import { authenticate, checkPermission } from '../middlewares/auth.middleware.js';

const router = express.Router();

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(process.cwd(), 'uploads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safeExt = path.extname(file.originalname).toLowerCase() || '.jpg';
    const randomHex = crypto.randomBytes(6).toString('hex');
    cb(null, `pod_${Date.now()}_${randomHex}${safeExt}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

router.use(authenticate);

router.get('/driver/earnings', deliveryController.getDriverEarnings);
router.get('/', checkPermission('DELIVERIES', 'READ'), deliveryController.getDeliveries);
router.get('/:id', checkPermission('DELIVERIES', 'READ'), deliveryController.getDeliveryById);
router.post('/', checkPermission('DELIVERIES', 'CREATE'), validate(createDeliverySchema), deliveryController.createDelivery);
router.post('/:id/proof-photo', upload.array('photos', 5), deliveryController.uploadProofPhoto);
router.put('/:id/cancel', checkPermission('DELIVERIES', 'MANAGE'), deliveryController.cancelDelivery);
router.put('/:id', checkPermission('DELIVERIES', 'UPDATE'), deliveryController.updateDelivery);
router.patch('/:id', checkPermission('DELIVERIES', 'UPDATE'), deliveryController.updateDelivery);
router.delete('/:id', checkPermission('DELIVERIES', 'MANAGE'), deliveryController.deleteDelivery);

export default router;
