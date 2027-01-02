import * as deliveryRepo from '../repositories/delivery.repository.js';
import * as orderRepo from '../repositories/order.repository.js';
import * as warehouseRepo from '../repositories/warehouse.repository.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/audit.js';
import prisma from '../config/db.js';

export const createDelivery = async (data, performerId, tenantId) => {
  const { items, ...deliveryData } = data;

  // Normalize pickup and drop-off aliases
  if (deliveryData.pickupLocation === undefined && (deliveryData.pickup_location !== undefined || deliveryData.pickup !== undefined)) {
    deliveryData.pickupLocation = deliveryData.pickup_location !== undefined ? deliveryData.pickup_location : deliveryData.pickup;
  }
  if (deliveryData.dropLocation === undefined && (deliveryData.drop_location !== undefined || deliveryData.location !== undefined || deliveryData.deliveryAddress !== undefined || deliveryData.delivery_address !== undefined || deliveryData.drop !== undefined)) {
    deliveryData.dropLocation = deliveryData.drop_location !== undefined
      ? deliveryData.drop_location
      : (deliveryData.location !== undefined
        ? deliveryData.location
        : (deliveryData.deliveryAddress !== undefined
          ? deliveryData.deliveryAddress
          : (deliveryData.delivery_address !== undefined ? deliveryData.delivery_address : deliveryData.drop)));
  }

  // Only keep fields that exist in the Delivery Prisma model to prevent
  // unknown fields (client, companyId, customerId, etc.) from crashing Prisma
  const validDeliveryFields = [
    'orderId', 'clientId', 'assignedTo', 'warehouseId', 'status',
    'dispatchDate', 'deliveryDate', 'remarks', 'missionType',
    'transportMode', 'vehicleRef', 'etaSchedule', 'requestDate',
    'dueDate', 'pickupLocation', 'dropLocation', 'routeDistance',
    'staffPayRate', 'deliveryFee'
  ];
  Object.keys(deliveryData).forEach(key => {
    if (!validDeliveryFields.includes(key)) delete deliveryData[key];
  });

  let order;
  if (data.orderId) {
    const numericOrderId = Number(data.orderId);
    if (!isNaN(numericOrderId)) {
      order = await orderRepo.findOrderById(numericOrderId);
    }

    if (!order) {
      const strId = String(data.orderId);
      if (strId.length >= 8) {
        // Just search directly if it looks like an order number format
        let formattedRef = strId;
        if (!strId.startsWith('ORD-') && strId.length === 8) {
          formattedRef = `ORD-${strId.slice(0, 4)}-${strId.slice(4)}`;
        }
        order = await prisma.order.findFirst({
          where: {
            orderNumber: formattedRef,
            ...(tenantId !== null && { tenantId })
          },
          include: { items: true }
        });
      }
    }
    if (!order) {
      const cleanDigits = String(data.orderId).replace(/\D/g, '');
      const parsedNum = cleanDigits ? Number(cleanDigits) : null;
      if (parsedNum) {
        order = await orderRepo.findOrderById(parsedNum);
      }
    }
    if (order) {
      data.orderId = order.id;
      deliveryData.orderId = order.id;
    }
  }

  if (!order) {
    // Auto-create an ad-hoc order to support "Deploy New Mission" standalone flow
    let clientIdToUse = data.clientId ? Number(data.clientId) : null;

    // Validate that clientIdToUse actually exists in the clients table
    if (clientIdToUse) {
      const clientExists = await prisma.client.findFirst({
        where: { id: clientIdToUse }
      });
      if (!clientExists) {
        // The provided ID might be a User ID instead of a Client ID.
        // Try to find the client by looking up the user's email.
        const userForClient = await prisma.user.findUnique({ where: { id: clientIdToUse } });
        if (userForClient?.email) {
          const clientByEmail = await prisma.client.findFirst({
            where: { email: userForClient.email }
          });
          if (clientByEmail) {
            clientIdToUse = clientByEmail.id;
          } else {
            clientIdToUse = null;
          }
        } else {
          clientIdToUse = null;
        }
      }
    }

    if (!clientIdToUse) {
      let defaultClient = await prisma.client.findFirst({});
      if (!defaultClient) {
        defaultClient = await prisma.client.create({
          data: {
            companyName: 'General Client',
            contactPerson: 'Default Client',
            email: 'client@zanezion.com',
            tenantId: tenantId || 1
          }
        });
      }
      clientIdToUse = defaultClient.id;
    }

    let adHocWarehouseId = data.warehouseId;
    if (!adHocWarehouseId) {
      const firstWarehouse = await prisma.warehouse.findFirst({ where: { ...(tenantId != null && { tenantId }) } });
      if (firstWarehouse) adHocWarehouseId = firstWarehouse.id;
    }
    if (!adHocWarehouseId) {
      const newWarehouse = await prisma.warehouse.create({
        data: {
          name: 'Main Warehouse',
          location: 'Default Location',
          tenantId: tenantId || 1
        }
      });
      adHocWarehouseId = newWarehouse.id;
    }

    // Parse manifest items from remarks to get actual item names and prices
    let manifestItems = [];
    try {
      const remarksData = typeof data.remarks === 'string' ? JSON.parse(data.remarks) : (data.remarks || {});
      if (Array.isArray(remarksData.manifestItems)) {
        manifestItems = remarksData.manifestItems;
      } else if (remarksData.package_details) {
        manifestItems = typeof remarksData.package_details === 'string'
          ? JSON.parse(remarksData.package_details)
          : remarksData.package_details;
      }
    } catch (e) { /* ignore parse errors */ }
    if (!Array.isArray(manifestItems)) manifestItems = [];

    data.warehouseId = adHocWarehouseId;
    deliveryData.warehouseId = adHocWarehouseId;

    const employee = await prisma.employee.findFirst({ where: { userId: performerId } });
    const orderCreatedById = employee ? employee.id : 1;

    let orderNumberToUse = undefined;
    if (data.orderId) {
      const strId = String(data.orderId);
      if (strId.startsWith('ORD-')) {
        orderNumberToUse = strId;
      } else if (strId.length >= 8) {
        orderNumberToUse = `ORD-${strId.slice(0, 4)}-${strId.slice(4)}`;
      }
    }

    const itemsToProcess = items || [];

    // Build valid order items preserving real item names and unit prices
    const validItems = await Promise.all(itemsToProcess.map(async (it, index) => {
      let itemExists = null;
      const numItemId = Number(it.itemId);
      if (it.itemId && !isNaN(numItemId) && numItemId > 0) {
        itemExists = await prisma.item.findFirst({
          where: { id: numItemId, ...(tenantId != null && { tenantId }) }
        });
      }

      const manifestItem = manifestItems[index] || {};
      const itemName = (manifestItem?.name || it.name || '').trim() || `Custom Item ${index + 1}`;
      const itemUnitPrice = Number(manifestItem?.price || manifestItem?.unitPrice || it.price || it.unitPrice || 0) || 0;
      const itemQty = Number(manifestItem?.qty || manifestItem?.quantity || it.quantity || it.qty || 1) || 1;

      return {
        ...(itemExists ? { itemId: itemExists.id } : {}),
        name: itemName,
        quantity: itemQty,
        unitPrice: itemUnitPrice,
        warehouseId: adHocWarehouseId
      };
    }));

    const itemsSourceForMeta = manifestItems.length > 0 ? manifestItems : validItems;
    let computedTotal = itemsSourceForMeta.reduce((sum, itm) => {
      const p = Number(itm.price || itm.unitPrice || 0) || 0;
      const q = Number(itm.qty || itm.quantity || 1) || 1;
      return sum + (p * q);
    }, 0);
    if (computedTotal === 0 && data.deliveryFee) computedTotal = Number(data.deliveryFee) || 0;

    // Build order metadata from manifest so order page shows correct info
    const orderMetadata = {};
    if (manifestItems.length > 0) {
      orderMetadata.manifestItems = manifestItems;
      orderMetadata.customItems = manifestItems;
    } else if (itemsToProcess.length > 0) {
      orderMetadata.customItems = itemsToProcess;
    }
    if (computedTotal > 0) {
      orderMetadata.total_amount = computedTotal;
      orderMetadata.subtotal = computedTotal;
    }
    const isChauffeur = (data.missionType === 'Chauffeur' || data.mission_type === 'Chauffeur' || String(data.missionType || data.mission_type || '').toLowerCase() === 'chauffeur');
    if (data.missionType || data.mission_type) {
      orderMetadata.missionType = isChauffeur ? 'Chauffeur' : (data.missionType || data.mission_type);
      orderMetadata.mission_type = isChauffeur ? 'Chauffeur' : (data.mission_type || data.missionType);
    }
    if (data.transportMode) orderMetadata.transportMode = data.transportMode;
    const resolvedCreatePickup = data.pickupLocation || data.pickup_location || data.pickup;
    if (resolvedCreatePickup) {
      orderMetadata.pickupLocation = resolvedCreatePickup;
      orderMetadata.pickup_location = resolvedCreatePickup;
    }
    const resolvedCreateDrop = data.dropLocation || data.drop_location || data.location || data.deliveryAddress || data.delivery_address || data.drop;
    if (resolvedCreateDrop) {
      orderMetadata.dropLocation = resolvedCreateDrop;
      orderMetadata.drop_location = resolvedCreateDrop;
      orderMetadata.location = resolvedCreateDrop;
      orderMetadata.deliveryAddress = resolvedCreateDrop;
    }

    order = await orderRepo.createOrder({
      orderNumber: orderNumberToUse,
      clientId: clientIdToUse,
      createdById: orderCreatedById,
      status: 'approved',
      orderType: isChauffeur ? 'CHAUFFEUR' : 'Delivery',
      priority: 'high',
      totalAmount: computedTotal,
      metadata: orderMetadata
    }, validItems, tenantId);

    data.orderId = order.id;
    deliveryData.orderId = order.id;
    deliveryData.clientId = clientIdToUse;
  }

  if (deliveryData.assignedTo !== undefined || deliveryData.assigned_driver !== undefined || deliveryData.driverId !== undefined) {
    const rawAssigned = deliveryData.assignedTo ?? deliveryData.assigned_driver ?? deliveryData.driverId;
    const targetUserId = Number(rawAssigned);
    if (rawAssigned === null || rawAssigned === '') {
      delete deliveryData.assignedTo;
    } else if (!isNaN(targetUserId) && targetUserId > 0) {
      let emp = await prisma.employee.findFirst({ where: { userId: targetUserId } });
      if (!emp) {
        emp = await prisma.employee.findUnique({ where: { id: targetUserId } });
      }
      if (!emp) {
        emp = await prisma.employee.findFirst({ where: { ...(tenantId != null && { tenantId }) } });
      }
      if (emp) {
        deliveryData.assignedTo = emp.id;
      } else {
        delete deliveryData.assignedTo;
      }
    } else {
      delete deliveryData.assignedTo;
    }
    delete deliveryData.assigned_driver;
    delete deliveryData.driverId;
  }

  const blockedStatuses = ['completed', 'Completed', 'cancelled', 'Cancelled', 'rejected', 'Rejected'];
  if (blockedStatuses.includes(order.status)) {
    throw new AppError(`Cannot create delivery for order in ${order.status} status`, 400);
  }

  // Resolve warehouseId if it's missing or null
  let warehouseId = data.warehouseId;
  if (!warehouseId && order.items && order.items.length > 0) {
    // Default to the warehouse of the first item in the order
    warehouseId = order.items[0].warehouseId;
  }

  if (!warehouseId) {
    let firstWarehouse = await prisma.warehouse.findFirst({
      where: {
        ...(tenantId != null && { tenantId })
      }
    });
    if (!firstWarehouse && tenantId !== 1) {
      firstWarehouse = await prisma.warehouse.findFirst({ where: { tenantId: 1 } });
    }
    if (firstWarehouse) {
      warehouseId = firstWarehouse.id;
    }
  }

  if (!warehouseId) {
    throw new AppError('Warehouse ID is required and no default warehouse could be found', 400);
  }

  // Update variables so downstream logic uses the resolved warehouseId
  data.warehouseId = warehouseId;
  deliveryData.warehouseId = warehouseId;

  const warehouse = await warehouseRepo.findWarehouseById(warehouseId);
  if (!warehouse || (tenantId !== null && warehouse.tenantId !== tenantId && warehouse.tenantId !== 1)) {
    throw new AppError('Warehouse not found', 404);
  }

  deliveryData.clientId = order.clientId;

  const validDeliveryItems = [];
  const itemsArray = Array.isArray(items) ? items : [];

  // Validate quantities: Delivery quantity cannot exceed (Order Quantity - Already Delivered Quantity)
  for (let i = 0; i < itemsArray.length; i++) {
    const item = itemsArray[i];
    let orderItem;

    if (item.orderItemId) {
      const numericOrderItemId = Number(item.orderItemId);
      if (!isNaN(numericOrderItemId) && numericOrderItemId > 0) {
        orderItem = order.items?.find(oi => oi.id == numericOrderItemId);
      }
    }

    if (!orderItem) {
      let numericItemId = Number(item.itemId);
      if (!isNaN(numericItemId) && numericItemId > 0) {
        orderItem = order.items?.find(oi => oi.itemId == numericItemId);
      }

      if (!orderItem && order.items && order.items[i]) {
        orderItem = order.items[i];
        item.itemId = orderItem.itemId;
      }
    }

    if (!orderItem || !orderItem.itemId) {
      // Bespoke/custom item or service without a corresponding inventory item in the DB.
      // We skip adding it to validDeliveryItems to avoid foreign key constraints.
      // The manifest data is already safely stored in the JSON remarks string.
      continue;
    }

    if (!item.orderItemId) {
      item.orderItemId = orderItem.id;
    }

    if (orderItem.warehouseId && orderItem.warehouseId !== data.warehouseId) {
      // Optional: Log mismatch but don't strictly block unless required
    }

    const alreadyDelivered = await deliveryRepo.getDeliveredQuantityForOrderItem(item.orderItemId);
    const remainingToDeliver = orderItem.quantity - alreadyDelivered;

    if (item.quantity > remainingToDeliver) {
      if (remainingToDeliver > 0) {
        item.quantity = remainingToDeliver;
      } else {
        continue;
      }
    }

    validDeliveryItems.push(item);
  }

  const newDelivery = await deliveryRepo.createDelivery(deliveryData, validDeliveryItems, tenantId);

  // If order was approved, draft or pending, mark it as ready_for_delivery automatically
  if (['draft', 'pending', 'Pending', 'approved'].includes(order.status)) {
    await orderRepo.updateOrderStatus(order.id, 'ready_for_delivery');
  }

  await logAudit({
    module: 'DELIVERIES',
    action: 'CREATE',
    description: `Created Delivery ${newDelivery.deliveryNumber} for Order ${order.orderNumber}`,
    newValue: newDelivery,
    performedBy: performerId
  });

  return newDelivery;
};

export const ensureDeliveryForOrder = async (orderOrId, tx = null) => {
  const client = tx || prisma;
  const order = typeof orderOrId === 'object' ? orderOrId : await client.order.findUnique({
    where: { id: Number(orderOrId) },
    include: { items: { include: { item: true } }, client: true }
  });
  if (!order || !order.id) return null;

  const existingDelivery = await client.delivery.findFirst({
    where: { orderId: order.id }
  });
  if (existingDelivery) return existingDelivery;

  let meta = {};
  if (typeof order.metadata === 'string') {
    try {
      meta = JSON.parse(order.metadata) || {};
    } catch (_) {
      meta = {};
    }
  } else if (order.metadata && typeof order.metadata === 'object') {
    meta = order.metadata;
  }

  // Ensure a valid warehouse exists
  let warehouse = await client.warehouse.findFirst({
    where: { ...(order.tenantId != null && { tenantId: order.tenantId }) }
  });
  if (!warehouse) {
    warehouse = await client.warehouse.findFirst();
  }
  if (!warehouse) {
    warehouse = await client.warehouse.create({
      data: {
        name: 'Main Distribution Hub',
        location: 'Central Depot',
        tenantId: order.tenantId || 1
      }
    });
  }

  // Ensure a valid clientId
  let clientIdToUse = order.clientId;
  if (!clientIdToUse) {
    const cl = await client.client.findFirst({
      where: { ...(order.tenantId != null && { tenantId: order.tenantId }) }
    });
    if (cl) {
      clientIdToUse = cl.id;
    } else {
      const anyClient = await client.client.findFirst();
      if (anyClient) {
        clientIdToUse = anyClient.id;
      } else {
        const defaultClient = await client.client.create({
          data: {
            companyName: 'General Client',
            contactPerson: 'Default Client',
            email: 'client@zanezion.com',
            tenantId: order.tenantId || 1
          }
        });
        clientIdToUse = defaultClient.id;
      }
    }
  }

  // Generate unique delivery number
  const lastDelivery = await client.delivery.findFirst({ orderBy: { id: 'desc' } });
  const nextNum = lastDelivery ? lastDelivery.id + 1 : 1;
  const deliveryNumber = `DEL-${new Date().getFullYear()}-${String(nextNum).padStart(4, '0')}`;

  const isChauffeur = order.orderType === 'CHAUFFEUR' || String(order.orderType || '').toUpperCase() === 'CHAUFFEUR';
  const pickupLocation = meta.pickupLocation || meta.pickup_location || order.pickupLocation || order.pickup_location || 'Warehouse Depot';
  const dropLocation = meta.dropLocation || meta.drop_location || meta.location || meta.deliveryAddress || order.location || order.deliveryAddress || 'Client Destination';

  // Construct manifest items list
  let manifestItems = [];
  if (Array.isArray(meta.manifestItems) && meta.manifestItems.length > 0) {
    manifestItems = meta.manifestItems;
  } else if (Array.isArray(meta.customItems) && meta.customItems.length > 0) {
    manifestItems = meta.customItems;
  } else if (Array.isArray(order.items) && order.items.length > 0) {
    manifestItems = order.items.map(it => ({
      name: it.name || it.item?.name || 'Asset Item',
      qty: it.quantity || it.qty || 1,
      price: it.price || it.unitPrice || 0
    }));
  } else {
    manifestItems = [{ name: meta.name || 'Order Package #' + order.id, qty: 1 }];
  }

  const remarksData = {
    manifestItems,
    items: manifestItems,
    storeName: meta.storeName || order.vendor?.name || null,
    customer_name: meta.customer_name || meta.client_name || order.client?.companyName || null,
    delivery_instructions: meta.delivery_instructions || null,
    route: dropLocation || ''
  };

  return await client.delivery.create({
    data: {
      tenantId: order.tenantId || 1,
      deliveryNumber,
      orderId: order.id,
      clientId: clientIdToUse,
      warehouseId: warehouse.id,
      status: 'pending',
      missionType: isChauffeur ? 'Chauffeur' : 'Delivery',
      transportMode: meta.deliveryType || meta.delivery_mode || 'Road',
      vehicleRef: meta.plateNumber || meta.vehicleId || null,
      pickupLocation,
      dropLocation,
      remarks: JSON.stringify(remarksData),
      ...(Array.isArray(order.items) && order.items.filter(it => it.id && it.itemId).length > 0 ? {
        items: {
          create: order.items.filter(it => it.id && it.itemId).map(it => ({
            tenantId: order.tenantId || 1,
            orderItemId: it.id,
            itemId: it.itemId,
            quantity: it.quantity
          }))
        }
      } : {})
    }
  });
};

export const getDeliveries = async (tenantId, query) => {
  // Auto-heal: Ensure all orders currently in 'logistics' status have a corresponding Delivery row
  try {
    const unmappedOrders = await prisma.order.findMany({
      where: {
        ...(tenantId !== null && { tenantId }),
        status: { in: ['logistics', 'ready_for_delivery', 'LOGISTICS', 'Logistics', 'assigned', 'Assigned', 'accepted', 'Accepted'] },
        deliveries: { none: {} }
      },
      include: { items: { include: { item: true } }, client: true }
    });
    for (const ord of unmappedOrders) {
      await ensureDeliveryForOrder(ord);
    }
  } catch (err) {
    console.error("Auto-heal unmapped deliveries error:", err);
  }

  return await deliveryRepo.findAllDeliveries(tenantId, query);
};

export const getDeliveryById = async (id, tenantId, clientId = null) => {
  const rawId = String(id || '').trim();
  const numId = !isNaN(Number(rawId)) ? Number(rawId) : (rawId.replace(/\D/g, '') ? Number(rawId.replace(/\D/g, '')) : NaN);

  let delivery = !isNaN(numId) ? await deliveryRepo.findDeliveryById(numId) : null;
  if (!delivery && !isNaN(numId)) {
    delivery = await prisma.delivery.findFirst({
      where: { orderId: numId },
      include: {
        items: { include: { item: true, orderItem: true } },
        client: true,
        order: true,
        assignee: { select: { firstName: true, lastName: true } },
        warehouse: { select: { name: true } },
        missions: true,
        proofs: true
      }
    });
  }
  if (!delivery && rawId) {
    delivery = await prisma.delivery.findFirst({
      where: { deliveryNumber: rawId },
      include: {
        items: { include: { item: true, orderItem: true } },
        client: true,
        order: true,
        assignee: { select: { firstName: true, lastName: true } },
        warehouse: { select: { name: true } },
        missions: true,
        proofs: true
      }
    });
  }

  if (!delivery || (tenantId !== null && delivery.tenantId !== tenantId) || (clientId !== null && delivery.clientId !== clientId)) {
    throw new AppError('Delivery not found', 404);
  }
  return delivery;
};

export const cancelDelivery = async (id, tenantId, performerId, clientId = null) => {
  const delivery = await getDeliveryById(id, tenantId, clientId);

  if (['dispatched', 'in_transit', 'delivered'].includes(delivery.status)) {
    throw new AppError(`Cannot cancel delivery in ${delivery.status} status`, 400);
  }

  await prisma.$transaction(async (tx) => {
    await deliveryRepo.updateDeliveryStatus(tx, id, 'cancelled');

    // Auto cancel associated missions if any
    await tx.mission.updateMany({
      where: { deliveryId: id, status: { notIn: ['completed', 'cancelled'] } },
      data: { status: 'cancelled' }
    });
  });

  await logAudit({
    module: 'DELIVERIES',
    action: 'CANCEL',
    description: `Cancelled Delivery ${delivery.deliveryNumber}`,
    oldValue: delivery,
    performedBy: performerId
  });

  return true;
};

export const updateDelivery = async (id, data, tenantId, performerId, clientId = null) => {
  const delivery = await getDeliveryById(id, tenantId, clientId);

  const isReassigningCancelled = ['cancelled', 'canceled'].includes(String(delivery.status || '').toLowerCase()) &&
    ['assigned', 'pending', 'ready_for_pickup', 'logistics'].includes(String(data.status || '').toLowerCase());

  if ((['cancelled', 'canceled'].includes(delivery.status) && !isReassigningCancelled) || (delivery.status === 'delivered' && !data.signature)) {
    throw new AppError(`Cannot update delivery in ${delivery.status} status`, 400);
  }

  // Determine if delivery is transitioning to delivered
  const normNewStatus = String(data.status || '').toLowerCase();
  const isTransitioningToDelivered = ['delivered', 'completed'].includes(normNewStatus) &&
    !['delivered', 'completed'].includes(String(delivery.status || '').toLowerCase());

  let updatedDelivery;

  // Build the update payload (same logic as deliveryRepo.updateDelivery)
  const parsedData = { ...data };
  if (parsedData.etaSchedule && !isNaN(new Date(parsedData.etaSchedule).getTime())) {
    parsedData.etaSchedule = new Date(parsedData.etaSchedule);
  } else {
    delete parsedData.etaSchedule;
  }
  if (parsedData.requestDate && !isNaN(new Date(parsedData.requestDate).getTime())) {
    parsedData.requestDate = new Date(parsedData.requestDate);
  } else {
    delete parsedData.requestDate;
  }
  if (parsedData.dueDate && !isNaN(new Date(parsedData.dueDate).getTime())) {
    parsedData.dueDate = new Date(parsedData.dueDate);
  } else {
    delete parsedData.dueDate;
  }

  const signature = parsedData.signature;
  delete parsedData.signature;
  delete parsedData.items;
  delete parsedData.deliveryNumber;
  delete parsedData.tenantId;

  if (['cancelled', 'canceled'].includes(String(parsedData.status || data.status || '').toLowerCase())) {
    if (delivery.assignedTo) {
      const existingMission = await prisma.mission.findFirst({
        where: { deliveryId: delivery.id, assignedEmployeeId: delivery.assignedTo }
      });
      if (existingMission) {
        await prisma.mission.updateMany({
          where: { deliveryId: delivery.id, status: { notIn: ['completed', 'cancelled'] } },
          data: { status: 'cancelled' }
        });
      } else {
        await prisma.mission.create({
          data: {
            tenantId: delivery.tenantId,
            missionNumber: `MSN-CXL-${delivery.id}-${Date.now().toString().slice(-4)}`,
            missionType: String(delivery.missionType || 'DELIVERY').toUpperCase(),
            deliveryId: delivery.id,
            orderId: delivery.orderId || null,
            assignedEmployeeId: delivery.assignedTo,
            status: 'cancelled',
            remarks: 'Cancelled and unassigned back to offers pool'
          }
        }).catch(() => {});
      }
    }
    parsedData.assignedTo = null;
  } else if (parsedData.assigned_driver !== undefined || parsedData.driverId !== undefined || parsedData.assignedTo !== undefined || parsedData.driver !== undefined || parsedData.driverName !== undefined) {
    const targetUserId = Number(parsedData.assigned_driver || parsedData.driverId || parsedData.assignedTo);
    if (parsedData.assignedTo === null || parsedData.assigned_driver === null || parsedData.driverId === null) {
      parsedData.assignedTo = null;
    } else if (!isNaN(targetUserId) && targetUserId > 0) {
      let emp = await prisma.employee.findFirst({ where: { userId: targetUserId }, include: { user: true } });
      if (!emp) {
        emp = await prisma.employee.findUnique({ where: { id: targetUserId }, include: { user: true } });
      }
      if (!emp) {
        emp = await prisma.employee.findFirst({ where: { tenantId }, include: { user: true } });
      }
      if (emp) {
        const empStatus = String(emp.status || '').toLowerCase();
        const userStatus = String(emp.user?.status || 'active').toLowerCase();
        if (['pending', 'rejected', 'suspended', 'inactive'].includes(empStatus) || ['pending', 'rejected', 'suspended', 'inactive'].includes(userStatus)) {
          throw new AppError('Cannot assign an unapproved or inactive driver. Driver must be approved first.', 400);
        }
        const isIndependent = String(emp.employeeCode || '').toUpperCase().startsWith('DRV-') ||
          String(emp.user?.employmentStatus || '').toLowerCase() === 'independent_driver';
        const isChauffeurOrRefrigerated =
          String(delivery.missionType || '').toLowerCase().includes('chauffeur') ||
          String(delivery.order?.orderType || '').toUpperCase() === 'CHAUFFEUR' ||
          String(delivery.remarks || '').toLowerCase().includes('refrigerat');
        if (isIndependent && isChauffeurOrRefrigerated) {
          throw new AppError('Chauffeur and refrigerated deliveries are restricted to approved ZaneZion staff.', 400);
        }
        parsedData.assignedTo = emp.id;
      }
    } else if (parsedData.driver || parsedData.driverName) {
      const dName = String(parsedData.driver || parsedData.driverName).trim();
      const nameParts = dName.split(' ');
      const emp = await prisma.employee.findFirst({
        where: {
          OR: [
            { firstName: { contains: nameParts[0] } },
            { user: { name: { contains: dName } } }
          ]
        }
      });
      if (emp) {
        parsedData.assignedTo = emp.id;
      }
    }
    delete parsedData.assigned_driver;
    delete parsedData.driverId;
  } else if (!delivery.assignedTo && performerId && ['assigned', 'at_pickup', 'picked_up', 'in_transit', 'approaching', 'delivered', 'completed'].includes(normNewStatus)) {
    const performerEmp = await prisma.employee.findFirst({ where: { userId: Number(performerId) } });
    if (performerEmp) {
      parsedData.assignedTo = performerEmp.id;
    }
  }

  if (parsedData.route_distance !== undefined) {
    const val = parseFloat(parsedData.route_distance);
    parsedData.routeDistance = !isNaN(val) ? val : null;
    delete parsedData.route_distance;
  }
  if (parsedData.staff_pay_rate !== undefined) {
    const val = parseFloat(parsedData.staff_pay_rate);
    parsedData.staffPayRate = !isNaN(val) ? val : null;
    delete parsedData.staff_pay_rate;
  }
  if (parsedData.delivery_fee !== undefined) {
    const val = parseFloat(parsedData.delivery_fee);
    parsedData.deliveryFee = !isNaN(val) ? val : null;
    delete parsedData.delivery_fee;
  }
  if (parsedData.vehicleRef !== undefined || parsedData.plate_number !== undefined || parsedData.plateNumber !== undefined || parsedData.vehicle_id !== undefined || parsedData.vehicle !== undefined) {
    parsedData.vehicleRef = String(parsedData.vehicleRef || parsedData.plateNumber || parsedData.plate_number || parsedData.vehicle_id || parsedData.vehicle || '').trim() || null;
    delete parsedData.plate_number;
    delete parsedData.plateNumber;
    delete parsedData.vehicle_id;
    delete parsedData.vehicle;
  }
  if (parsedData.mode !== undefined || parsedData.transportMode !== undefined) {
    parsedData.transportMode = String(parsedData.mode || parsedData.transportMode || 'Road');
    delete parsedData.mode;
  }

  // Normalize pickup address aliases
  if (parsedData.pickupLocation !== undefined || parsedData.pickup_location !== undefined || parsedData.pickup !== undefined) {
    const rawPickup = parsedData.pickupLocation !== undefined
      ? parsedData.pickupLocation
      : (parsedData.pickup_location !== undefined ? parsedData.pickup_location : parsedData.pickup);
    parsedData.pickupLocation = rawPickup !== null ? String(rawPickup).trim() : null;
    delete parsedData.pickup_location;
    delete parsedData.pickup;
  }

  // Normalize drop-off address aliases
  if (parsedData.dropLocation !== undefined || parsedData.drop_location !== undefined || parsedData.location !== undefined || parsedData.deliveryAddress !== undefined || parsedData.delivery_address !== undefined || parsedData.drop !== undefined) {
    const rawDrop = parsedData.dropLocation !== undefined
      ? parsedData.dropLocation
      : (parsedData.drop_location !== undefined
        ? parsedData.drop_location
        : (parsedData.location !== undefined
          ? parsedData.location
          : (parsedData.deliveryAddress !== undefined
            ? parsedData.deliveryAddress
            : (parsedData.delivery_address !== undefined
              ? parsedData.delivery_address
              : parsedData.drop))));
    parsedData.dropLocation = rawDrop !== null ? String(rawDrop).trim() : null;
    delete parsedData.drop_location;
    delete parsedData.location;
    delete parsedData.deliveryAddress;
    delete parsedData.delivery_address;
    delete parsedData.drop;
  }

  // Remove any remaining unknown keys not in schema
  const allowedKeys = [
    'orderId', 'clientId', 'assignedTo', 'warehouseId', 'status',
    'dispatchDate', 'deliveryDate', 'remarks', 'missionType',
    'transportMode', 'vehicleRef', 'etaSchedule', 'requestDate',
    'dueDate', 'pickupLocation', 'dropLocation', 'routeDistance',
    'staffPayRate', 'deliveryFee'
  ];

  Object.keys(parsedData).forEach(key => {
    if (!allowedKeys.includes(key)) {
      delete parsedData[key];
    }
  });

  if (signature) {
    const existingPOD = await prisma.proofOfDelivery.findFirst({
      where: { deliveryId: delivery.id }
    });
    if (existingPOD) {
      await prisma.proofOfDelivery.update({
        where: { id: existingPOD.id },
        data: { receiverSignature: signature, receiverName: signature }
      });
    } else {
      await prisma.proofOfDelivery.create({
        data: {
          deliveryId: delivery.id,
          tenantId: delivery.tenantId,
          receiverName: signature,
          receiverSignature: signature
        }
      });
    }
  }

  const targetDeliveryId = delivery.id;

  if (isTransitioningToDelivered && (!delivery.orderId || isNaN(Number(delivery.orderId)))) {
    // For standalone deliveries without an order: decrement stock upon full delivery
    await prisma.$transaction(async (tx) => {
      updatedDelivery = await tx.delivery.update({
        where: { id: targetDeliveryId },
        data: parsedData,
        include: { items: true, client: true, order: true }
      });

      for (const item of (delivery.items || [])) {
        const stock = await tx.inventoryStock.findUnique({
          where: { warehouseId_itemId: { warehouseId: delivery.warehouseId, itemId: item.itemId } }
        });

        if (stock) {
          await tx.inventoryStock.update({
            where: { id: stock.id },
            data: { quantity: { decrement: item.quantity } }
          });

          await tx.stockMovement.create({
            data: {
              tenantId: delivery.tenantId,
              warehouseId: delivery.warehouseId,
              itemId: item.itemId,
              movementType: 'OUT',
              quantity: item.quantity,
              referenceType: 'DELIVERY',
              remarks: `Fulfilled via Delivery #${delivery.deliveryNumber || targetDeliveryId} delivered to recipient`
            }
          });
        }
      }
    });
  } else {
    // Plain update (if linked to order, the order update below handles atomic order stock deduction)
    updatedDelivery = await deliveryRepo.updateDelivery(targetDeliveryId, parsedData);
  }

  // Cross-portal synchronization: Update linked Order with driver, vehicle, and addresses
  if (delivery.orderId && !isNaN(Number(delivery.orderId)) && Number(delivery.orderId) > 0) {
    let orderTargetStatus = null;
    const normDelStatus = String(data.status || parsedData.status || '').toLowerCase().replace(/\s+/g, '_');
    if (['cancelled', 'canceled'].includes(normDelStatus)) {
      orderTargetStatus = 'cancelled';
      await prisma.mission.updateMany({
        where: { deliveryId: delivery.id, status: { notIn: ['completed', 'cancelled'] } },
        data: { status: 'cancelled' }
      }).catch(() => {});
    } else if (['delivered', 'completed'].includes(normDelStatus)) {
      orderTargetStatus = 'completed';
    } else if (['in_transit', 'en_route', 'dispatched', 'on_way'].includes(normDelStatus)) {
      orderTargetStatus = 'in_transit';
    } else if (['arrived'].includes(normDelStatus)) {
      orderTargetStatus = 'arrived';
    } else if (['assigned', 'accepted'].includes(normDelStatus) || (parsedData.assignedTo && parsedData.assignedTo > 0)) {
      orderTargetStatus = 'assigned';
    } else if (normDelStatus === 'pending' || parsedData.assignedTo === null) {
      orderTargetStatus = 'logistics';
    }

    try {
      const existingOrder = await prisma.order.findFirst({
        where: {
          id: Number(delivery.orderId),
          tenantId: delivery.tenantId
        }
      });
      if (existingOrder) {
        let orderMeta = typeof existingOrder.metadata === 'string' ? JSON.parse(existingOrder.metadata) : (existingOrder.metadata || {});

        const finalEmployeeId = parsedData.assignedTo !== undefined ? parsedData.assignedTo : delivery.assignedTo;
        let driverName = null;
        let driverUserId = null;
        let driverPhotoUrl = null;
        if (finalEmployeeId) {
          const emp = await prisma.employee.findUnique({
            where: { id: Number(finalEmployeeId) },
            include: { user: true }
          });
          if (emp) {
            driverName = `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || emp.user?.name;
            driverUserId = emp.user?.id || emp.userId;
            driverPhotoUrl = emp.user?.avatar || null;
          }
        }

        const finalVehicleRef = parsedData.vehicleRef !== undefined ? parsedData.vehicleRef : delivery.vehicleRef;

        const updatedOrderMeta = {
          ...orderMeta,
          ...(driverName ? { driverName, adminApproved: true } : {}),
          ...(driverUserId ? { driver_user_id: driverUserId, driverId: driverUserId } : {}),
          ...(driverPhotoUrl ? { driverPhotoUrl } : {}),
          ...(finalVehicleRef ? { plateNumber: finalVehicleRef, vehicleId: finalVehicleRef, vehicle: finalVehicleRef } : {})
        };

        if (parsedData.pickupLocation !== undefined) {
          updatedOrderMeta.pickupLocation = parsedData.pickupLocation;
          updatedOrderMeta.pickup_location = parsedData.pickupLocation;
        }

        if (parsedData.dropLocation !== undefined) {
          updatedOrderMeta.dropLocation = parsedData.dropLocation;
          updatedOrderMeta.drop_location = parsedData.dropLocation;
          updatedOrderMeta.location = parsedData.dropLocation;
          updatedOrderMeta.deliveryAddress = parsedData.dropLocation;
        }

        if (Array.isArray(updatedOrderMeta.customItems) && updatedOrderMeta.customItems.length > 0 && updatedOrderMeta.customItems[0]) {
          const c0 = { ...updatedOrderMeta.customItems[0] };
          if (parsedData.pickupLocation !== undefined) {
            c0.pickupLocation = parsedData.pickupLocation;
            c0.pickup_location = parsedData.pickupLocation;
          }
          if (parsedData.dropLocation !== undefined) {
            c0.dropLocation = parsedData.dropLocation;
            c0.drop_location = parsedData.dropLocation;
            c0.location = parsedData.dropLocation;
            c0.deliveryAddress = parsedData.dropLocation;
          }
          if (finalVehicleRef) {
            c0.plateNumber = finalVehicleRef;
            c0.vehicleId = finalVehicleRef;
            c0.vehicle = finalVehicleRef;
          }
          if (driverName) {
            c0.driverName = driverName;
          }
          if (driverUserId) {
            c0.driver_user_id = driverUserId;
            c0.driverId = driverUserId;
          }
          updatedOrderMeta.customItems = [
            c0,
            ...updatedOrderMeta.customItems.slice(1)
          ];
        }

        await prisma.order.update({
          where: { id: existingOrder.id },
          data: {
            ...(orderTargetStatus ? { status: orderTargetStatus } : {}),
            metadata: updatedOrderMeta
          }
        });
      }
    } catch (syncErr) {
      console.error('[Delivery -> Order Sync Error]', syncErr);
    }
  }

  // Cross-portal synchronization: Update linked Mission
  const finalAssignedEmployee = parsedData.assignedTo !== undefined ? parsedData.assignedTo : delivery.assignedTo;
  if (finalAssignedEmployee) {
    try {
      const emp = await prisma.employee.findUnique({
        where: { id: Number(finalAssignedEmployee) },
        include: { user: true }
      });
      const dName = emp ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || emp.user?.name : null;
      const vRef = parsedData.vehicleRef !== undefined ? parsedData.vehicleRef : delivery.vehicleRef;
      await prisma.mission.updateMany({
        where: {
          OR: [
            { deliveryId: targetDeliveryId },
            ...(delivery.orderId ? [{ orderId: delivery.orderId }] : [])
          ]
        },
        data: {
          assignedEmployeeId: finalAssignedEmployee,
          status: 'assigned',
          metadata: {
            ...(dName ? { driverName: dName } : {}),
            ...(emp ? { driverId: emp.user?.id || emp.userId } : {}),
            ...(vRef ? { plateNumber: vRef, vehicleId: vRef } : {})
          }
        }
      });
    } catch (mErr) {
      console.error('[Delivery -> Mission Sync Error]', mErr);
    }
  }

  await logAudit({
    module: 'DELIVERIES',
    action: 'UPDATE',
    description: `Updated Delivery ${delivery.deliveryNumber}`,
    oldValue: delivery,
    newValue: updatedDelivery,
    performedBy: performerId
  });

  return updatedDelivery;
};

export const deleteDelivery = async (id, tenantId, performerId, clientId = null) => {
  const delivery = await getDeliveryById(id, tenantId, clientId);

  await prisma.$transaction(async (tx) => {
    // 1. Unlink Invoices
    await tx.invoice.updateMany({
      where: { deliveryId: id },
      data: { deliveryId: null }
    });

    // 2. Delete associated proofs
    await tx.proofOfDelivery.deleteMany({
      where: { deliveryId: id }
    });

    // 3. Delete associated missions
    await tx.mission.deleteMany({
      where: { deliveryId: id }
    });

    // 4. Delete associated items
    await tx.deliveryItem.deleteMany({
      where: { deliveryId: id }
    });

    // 5. Finally delete the delivery itself
    await tx.delivery.delete({
      where: { id }
    });

    // 6. Revert the order status so it isn't permanently stuck as 'assigned'
    if (delivery.orderId) {
      try {
        await tx.order.update({
          where: { id: delivery.orderId },
          data: { status: 'logistics' }
        });
      } catch (_) { }
    }
  });

  await logAudit({
    module: 'DELIVERIES',
    action: 'DELETE',
    description: `Deleted Delivery ${delivery.deliveryNumber}`,
    oldValue: delivery,
    performedBy: performerId
  });

  return true;
};

export const saveDeliveryProofPhotos = async (id, files, type, tenantId, performerId) => {
  const delivery = await getDeliveryById(id, tenantId, null);
  const uploadedUrls = (files || []).map((f) => `/uploads/${f.filename}`);
  if (uploadedUrls.length === 0) {
    throw new AppError('At least one photo file is required', 400);
  }

  const existingPOD = await prisma.proofOfDelivery.findFirst({
    where: { deliveryId: delivery.id }
  });

  if (type === 'pickup') {
    const pickupNote = `[Pickup Photos: ${uploadedUrls.join(', ')}]`;
    const nextRemarks = delivery.remarks ? `${delivery.remarks}\n${pickupNote}` : pickupNote;
    await prisma.delivery.update({
      where: { id: delivery.id },
      data: { remarks: nextRemarks }
    });
  } else {
    const photoUrl = uploadedUrls[0];
    if (existingPOD) {
      await prisma.proofOfDelivery.update({
        where: { id: existingPOD.id },
        data: { deliveryPhoto: photoUrl }
      });
    } else {
      await prisma.proofOfDelivery.create({
        data: {
          deliveryId: delivery.id,
          tenantId: delivery.tenantId,
          receiverName: 'Recipient',
          deliveryPhoto: photoUrl
        }
      });
    }
  }

  await logAudit({
    module: 'DELIVERIES',
    action: 'PROOF_PHOTO',
    description: `Uploaded ${type || 'pod'} photo(s) for Delivery ${delivery.deliveryNumber}`,
    newValue: { urls: uploadedUrls },
    performedBy: performerId
  });

  return { deliveryId: delivery.id, type: type || 'pod', urls: uploadedUrls };
};

export const getDriverEarnings = async (userId, tenantId) => {
  const employee = await prisma.employee.findFirst({ where: { userId } });
  const driverScopeWhere = {
    ...(tenantId != null ? { tenantId } : {}),
    ...(employee ? { assignedTo: employee.id } : {})
  };

  const allDriverDeliveries = await prisma.delivery.findMany({
    where: driverScopeWhere,
    include: {
      items: true,
      order: true,
      invoices: true
    },
    orderBy: { updatedAt: 'desc' }
  });

  const completed = allDriverDeliveries.filter((d) =>
    ['delivered', 'completed'].includes(String(d.status || '').toLowerCase())
  );
  const cancelledFromDeliveries = allDriverDeliveries.filter((d) =>
    ['cancelled', 'canceled'].includes(String(d.status || '').toLowerCase())
  ).length;
  const cancelledMissionsCount = employee
    ? await prisma.mission.count({
        where: {
          assignedEmployeeId: employee.id,
          status: { in: ['cancelled', 'canceled'] }
        }
      })
    : 0;
  const cancelledCount = Math.max(cancelledFromDeliveries, cancelledMissionsCount);
  const incidents = allDriverDeliveries.filter((d) =>
    ['failed', 'problem'].includes(String(d.status || '').toLowerCase())
  ).length;
  const totalAssigned = Math.max(allDriverDeliveries.length, completed.length + cancelledCount + incidents);

  const todayStr = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  let totalEarned = 0;
  let totalMiles = 0;

  const earnings = completed.map((d) => {
    const total = Number(d.deliveryFee) || Number(d.staffPayRate) || 0;
    const miles = Number(d.routeDistance ?? 0);
    const itemsArr = Array.isArray(d.items) ? d.items : [];
    const isMulti = itemsArr.length > 1;
    const stopPay = isMulti ? 2.0 : 0;
    const basePay = Number(((total - stopPay) * 0.55).toFixed(2));
    const distancePay = Number(((total - stopPay) * 0.30).toFixed(2));
    const handlingPay = Number(Math.max(0, total - stopPay - basePay - distancePay).toFixed(2));

    totalEarned += total;
    totalMiles += miles;

    const updated = d.updatedAt ? new Date(d.updatedAt) : new Date();
    const dateStr = updated.toISOString().slice(0, 10);
    const periodTag = dateStr === todayStr ? 'Today' : updated >= weekAgo ? 'This Week' : 'This Month';

    const hasPaidInvoice = Array.isArray(d.invoices) && d.invoices.some((inv) => String(inv.status || '').toLowerCase() === 'paid');

    return {
      id: d.order?.orderNumber || d.deliveryNumber || `DEL-${d.id}`,
      date: periodTag,
      route: `${d.pickupLocation || 'Nassau Pickup'} -> ${d.dropLocation || 'Customer Drop-off'}`,
      basePay,
      distancePay,
      stopPay,
      handlingPay,
      tips: 0,
      incentives: 0,
      adjustments: 0,
      total: Number(total.toFixed(2)),
      miles: Number(miles.toFixed(1)),
      status: hasPaidInvoice ? 'Paid' : 'Pending',
      completedAt: updated.toISOString()
    };
  });

  let onTimeChecked = 0;
  let onTimeCount = 0;
  let activeMs = 0;

  completed.forEach((d) => {
    const start = d.dispatchDate ? new Date(d.dispatchDate) : (d.createdAt ? new Date(d.createdAt) : null);
    const end = d.deliveryDate ? new Date(d.deliveryDate) : (d.updatedAt ? new Date(d.updatedAt) : null);
    if (start && end && end > start) {
      const diffMs = end.getTime() - start.getTime();
      if (diffMs < 24 * 60 * 60 * 1000) {
        activeMs += diffMs;
      }
    }
    const deadline = d.etaSchedule || d.dueDate;
    if (deadline && end) {
      onTimeChecked += 1;
      if (end.getTime() <= new Date(deadline).getTime()) {
        onTimeCount += 1;
      }
    }
  });

  const acceptanceRate = totalAssigned > 0
    ? Number((((totalAssigned - cancelledCount) / totalAssigned) * 100).toFixed(1))
    : null;
  const cancellationRate = totalAssigned > 0
    ? Number(((cancelledCount / totalAssigned) * 100).toFixed(1))
    : null;
  const onTimeRate = onTimeChecked > 0
    ? Number(((onTimeCount / onTimeChecked) * 100).toFixed(1))
    : (completed.length > 0 ? 100 : null);
  const activeHours = Number((activeMs / (1000 * 60 * 60)).toFixed(1));

  return {
    earnings,
    summary: {
      totalEarned: Number(totalEarned.toFixed(2)),
      totalDelivered: earnings.length,
      totalMiles: Number(totalMiles.toFixed(1)),
      rating: earnings.length > 0 ? 5.0 : null,
      acceptanceRate,
      onTimeRate,
      cancellationRate,
      activeHours,
      incidents
    }
  };
};
