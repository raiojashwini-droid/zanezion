import * as trackingService from '../services/tracking.service.js';
import * as trackingRepository from '../repositories/tracking.repository.js';
import prisma from '../config/db.js';
import { sendResponse } from '../utils/response.js';

import { resolveTenantId } from '../utils/tenantResolver.js';
export const createTracking = async (req, res, next) => {
  try {
    const isSuperAdmin = req.user.role?.name === 'SUPER_ADMIN';
    const tenantIdToUse = isSuperAdmin ? (req.body.tenantId || req.user.tenantId || 1) : (req.user.tenantId || 1);

    const tracking = await trackingService.createTracking(req.body, req.user.id, tenantIdToUse);
    sendResponse(res, 201, 'Asset tracking initiated successfully', tracking);
  } catch (error) {
    next(error);
  }
};

export const getMyOrderTracking = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    const userEmail = String(req.user?.email || '').toLowerCase();
    const tenantId = req.user?.tenantId ? Number(req.user.tenantId) : 1;

    const activeStatuses = ['assigned', 'dispatched', 'at_pickup', 'picked_up', 'in_transit', 'en_route', 'approaching', 'arrived'];
    const deliveries = await prisma.delivery.findMany({
      where: {
        tenantId,
        status: { in: activeStatuses },
      },
      include: {
        client: { select: { id: true, email: true } },
        order: { select: { id: true, metadata: true } },
        assignee: { select: { firstName: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });

    const myDeliveries = deliveries.filter((d) => {
      if (d.client?.email && userEmail && d.client.email.toLowerCase() === userEmail) return true;
      if (req.user?.clientId && Number(d.clientId) === Number(req.user.clientId)) return true;
      const meta = typeof d.order?.metadata === 'string'
        ? (() => { try { return JSON.parse(d.order.metadata); } catch { return {}; } })()
        : (d.order?.metadata || {});
      const metaUid = meta.userId || meta.user_id || meta.customer_id || meta.created_by;
      if (metaUid && Number(metaUid) === Number(userId)) return true;
      if (meta.email && userEmail && String(meta.email).toLowerCase() === userEmail) return true;
      return false;
    });

    const allTrackers = await trackingRepository.findAllTracking(tenantId);
    const trackerMap = new Map((allTrackers || []).map((t) => [String(t.trackerId), t]));

    const result = myDeliveries.map((d) => {
      const tracker = trackerMap.get(`DEL-${d.id}`) || null;
      return {
        deliveryId: d.id,
        deliveryNumber: d.deliveryNumber,
        orderId: d.orderId,
        status: d.status,
        driverFirstName: d.assignee?.firstName || null,
        vehicle: d.vehicleRef || null,
        location: tracker?.location || null,
        eta: tracker?.eta || null,
        signal: tracker?.signal || null,
        updatedAt: tracker?.updatedAt || d.updatedAt,
      };
    });

    sendResponse(res, 200, 'Active order tracking fetched successfully', result);
  } catch (error) {
    next(error);
  }
};

export const getTracking = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantId(req);

    const result = await trackingService.getTracking(tenantIdToFilter);
    sendResponse(res, 200, 'Tracking fetched successfully', result);
  } catch (error) {
    next(error);
  }
};

export const updateTracking = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantId(req);

    const tracking = await trackingService.updateTracking(req.params.id, req.body, tenantIdToFilter, req.user.id);
    sendResponse(res, 200, 'Tracking updated successfully', tracking);
  } catch (error) {
    next(error);
  }
};

export const deleteTracking = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantId(req);

    await trackingService.deleteTracking(req.params.id, tenantIdToFilter, req.user.id);
    sendResponse(res, 200, 'Tracking deleted successfully', null);
  } catch (error) {
    next(error);
  }
};
