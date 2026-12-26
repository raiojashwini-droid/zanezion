import * as deliveryService from '../services/delivery.service.js';
import { sendResponse } from '../utils/response.js';
import { emitToTenant } from '../utils/socket.js';

import { resolveTenantId, resolveTenantIdForOperations } from '../utils/tenantResolver.js';

export const createDelivery = async (req, res, next) => {
  try {
    const isSuperAdmin = req.user.role?.name === 'SUPER_ADMIN';
    const tenantIdToUse = isSuperAdmin ? (req.body.tenantId || req.user.tenantId || 1) : (req.user.tenantId || 1);

    const delivery = await deliveryService.createDelivery(req.body, req.user.id, tenantIdToUse);
    emitToTenant(delivery.tenantId, 'delivery_new', delivery);
    sendResponse(res, 201, 'Delivery created successfully', delivery);
  } catch (error) {
    next(error);
  }
};

export const getDeliveries = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const roleName = String(req.user.role?.name || req.user.role || '').toUpperCase();

    if (['INDIVIDUAL_CLIENT', 'CUSTOMER'].includes(roleName)) {
      let resolvedClientId = req.user.clientId;
      if (!resolvedClientId) {
        const clientRec = await prisma.client.findFirst({
          where: {
            OR: [
              { email: req.user.email },
              { companyName: req.user.name || '' }
            ]
          }
        });
        if (clientRec) resolvedClientId = clientRec.id;
      }
      if (resolvedClientId) {
        req.query.clientId = resolvedClientId;
      } else {
        req.query.clientId = -1; // Unlinked customer has 0 deliveries
      }
    } else if (['BUSINESS_CLIENT', 'CLIENT'].includes(roleName)) {
      let resolvedClientId = req.user.clientId;
      if (!resolvedClientId) {
        const clientRec = await prisma.client.findFirst({
          where: {
            OR: [
              { email: req.user.email },
              { companyName: req.user.name || '' }
            ]
          }
        });
        if (clientRec) resolvedClientId = clientRec.id;
      }
      if (resolvedClientId) {
        req.query.clientId = resolvedClientId;
      }
    }

    const result = await deliveryService.getDeliveries(tenantIdToFilter, req.query);
    sendResponse(res, 200, 'Deliveries fetched successfully', result);
  } catch (error) {
    next(error);
  }
};

const parseDeliveryParamId = (param) => {
  const str = String(param || '').trim();
  if (!isNaN(Number(str))) return Number(str);
  const digits = str.replace(/\D/g, '');
  return digits ? Number(digits) : str;
};

export const getDeliveryById = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const roleName = String(req.user.role?.name || req.user.role || '').toUpperCase();
    const clientIdToFilter = ['INDIVIDUAL_CLIENT', 'CUSTOMER', 'BUSINESS_CLIENT', 'CLIENT', 'SAAS_CLIENT'].includes(roleName) ? req.user.clientId : null;

    const delivery = await deliveryService.getDeliveryById(parseDeliveryParamId(req.params.id), tenantIdToFilter, clientIdToFilter);
    sendResponse(res, 200, 'Delivery fetched successfully', delivery);
  } catch (error) {
    next(error);
  }
};

export const cancelDelivery = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const roleName = req.user.role?.name?.toUpperCase();
    const clientIdToFilter = ['INDIVIDUAL_CLIENT', 'CUSTOMER', 'BUSINESS_CLIENT', 'CLIENT'].includes(roleName) ? req.user.clientId : null;

    await deliveryService.cancelDelivery(parseDeliveryParamId(req.params.id), tenantIdToFilter, req.user.id, clientIdToFilter);
    sendResponse(res, 200, 'Delivery cancelled successfully');
  } catch (error) {
    next(error);
  }
};

export const updateDelivery = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const roleName = req.user.role?.name?.toUpperCase();
    const clientIdToFilter = ['INDIVIDUAL_CLIENT', 'CUSTOMER'].includes(roleName) ? req.user.clientId : null;

    const delivery = await deliveryService.updateDelivery(parseDeliveryParamId(req.params.id), req.body, tenantIdToFilter, req.user.id, clientIdToFilter);
    emitToTenant(delivery.tenantId, 'delivery_update', delivery);
    sendResponse(res, 200, 'Delivery updated successfully', delivery);
  } catch (error) {
    next(error);
  }
};

export const deleteDelivery = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const roleName = req.user.role?.name?.toUpperCase();
    const clientIdToFilter = ['INDIVIDUAL_CLIENT', 'CUSTOMER'].includes(roleName) ? req.user.clientId : null;

    await deliveryService.deleteDelivery(parseDeliveryParamId(req.params.id), tenantIdToFilter, req.user.id, clientIdToFilter);
    sendResponse(res, 200, 'Delivery and associated records deleted successfully');
  } catch (error) {
    next(error);
  }
};

export const uploadProofPhoto = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const type = String(req.body?.type || 'pod').toLowerCase();
    const files = req.files && req.files.length > 0 ? req.files : (req.file ? [req.file] : []);
    const result = await deliveryService.saveDeliveryProofPhotos(
      parseDeliveryParamId(req.params.id),
      files,
      type,
      tenantIdToFilter,
      req.user.id
    );
    sendResponse(res, 200, 'Proof photo uploaded successfully', result);
  } catch (error) {
    next(error);
  }
};

export const getDriverEarnings = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantIdForOperations(req);
    const result = await deliveryService.getDriverEarnings(req.user.id, tenantIdToFilter);
    sendResponse(res, 200, 'Driver earnings fetched successfully', result);
  } catch (error) {
    next(error);
  }
};
