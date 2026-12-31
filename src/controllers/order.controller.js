import * as orderService from '../services/order.service.js';
import { sendResponse } from '../utils/response.js';
import prisma from '../config/db.js';
import { resolveTenantId, resolveTenantIdForOperations } from '../utils/tenantResolver.js';



export const createOrder = async (req, res, next) => {
  try {
    // Normalize payload to handle both snake_case and camelCase
    let incomingClientId = req.body.clientId ?? req.body.customer_id;
    let incomingVendorId = req.body.vendorId ?? req.body.vendor_id;
    let incomingCompanyId = req.body.companyId ?? req.body.company_id;

    const rawRole = typeof req.user?.role === 'string' ? req.user.role : (req.user?.role?.name || req.user?.roleName || '');
    const roleName = String(rawRole).toUpperCase();
    const userTenant = req.user?.tenantId ? Number(req.user.tenantId) : 1;
    const isCustomerRole = ['INDIVIDUAL_CLIENT', 'CUSTOMER'].includes(roleName);
    const isBusinessClient = req.user.role?.name === 'BUSINESS_CLIENT' || req.user.role?.name === 'CLIENT';
    let tenantIdToUse = (userTenant !== 1)
      ? userTenant
      : (req.body.tenantId
          ? Number(req.body.tenantId)
          : (incomingCompanyId && !isNaN(Number(incomingCompanyId)) && Number(incomingCompanyId) > 0
              ? Number(incomingCompanyId)
              : resolveTenantId(req)));

    // Fallback: If tenantIdToUse resolved to 1 but customer's client record belongs to a SaaS tenant
    if (tenantIdToUse === 1 && req.user.email) {
      const saasClientRec = await prisma.client.findFirst({
        where: { email: req.user.email, tenantId: { not: 1 } }
      });
      if (saasClientRec?.tenantId) {
        tenantIdToUse = saasClientRec.tenantId;
      }
    }
    req.body.tenantId = tenantIdToUse;

    // Try to parse clientId from payload
    let parsedClientId = incomingClientId && incomingClientId !== "" && incomingClientId !== "CLT-GUEST" ? Number(incomingClientId) : null;

    // If clientId is missing/invalid (e.g. customer/staff user sending 'CLT-GUEST' or nothing),
    // auto-resolve from their user account via email → find or create a Client record.
    if (!parsedClientId || isNaN(parsedClientId) || parsedClientId <= 0) {
      let clientRecord = null;
      if (req.user.email) {
        if (req.user.tenantId && req.user.tenantId !== 1) {
          clientRecord = await prisma.client.findFirst({
            where: { email: req.user.email, tenantId: req.user.tenantId }
          });
        }
        if (!clientRecord) {
          clientRecord = await prisma.client.findFirst({
            where: { email: req.user.email }
          });
        }
      }

      if (!clientRecord && req.user.name) {
        clientRecord = await prisma.client.findFirst({
          where: { companyName: req.user.name }
        });
      }

      if (!clientRecord) {
        const clientCode = `CLT-${Date.now().toString().slice(-8)}`;
        clientRecord = await prisma.client.create({
          data: {
            tenantId: tenantIdToUse,
            companyName: req.user.name || req.user.email || 'Guest Client',
            clientCode,
            contactPerson: req.user.name || 'Guest',
            email: req.user.email || `guest-${Date.now()}@zanezion.com`,
            phone: req.user.phone || '0000000000',
            clientType: 'individual',
            status: 'active',
          }
        });
      }
    }

    // For customers, their orders MUST strictly belong to their own client record on their tenant
    if (isMerchantRole) {
      const vendorRec = req.user.email
        ? await prisma.vendor.findFirst({ where: { email: req.user.email }, select: { id: true } })
        : null;
      req.query.vendorId = vendorRec ? vendorRec.id : -1;
    } else if (isCustomerRole) {
      let customerClient = null;
      if (req.user.email) {
        if (req.user.tenantId && req.user.tenantId !== 1) {
          customerClient = await prisma.client.findFirst({
            where: { email: req.user.email, tenantId: Number(req.user.tenantId) }
          });
        }
        if (!customerClient) {
          customerClient = await prisma.client.findFirst({
            where: { email: req.user.email }
          });
        }
      }
      if (customerClient) {
        parsedClientId = customerClient.id;
      }
      // Customer orders always start in 'created' state awaiting admin approval
      req.body.status = 'created';
    } else if (isBusinessClient) {
      req.body.status = 'created';
    }

    req.body.clientId = parsedClientId;

    // Safely parse vendorId and companyId
    req.body.vendorId = incomingVendorId && incomingVendorId !== "" ? Number(incomingVendorId) : null;
    req.body.companyId = incomingCompanyId && incomingCompanyId !== "" ? Number(incomingCompanyId) : null;
    const existingMeta = typeof req.body.metadata === 'string'
      ? (JSON.parse(req.body.metadata) || {})
      : (req.body.metadata || {});

    req.body.metadata = {
      ...existingMeta,
      customer_id: req.user.id,
      created_by: req.user.id,
      user_id: req.user.id,
      email: req.user.email,
      customer_name: req.user.name || 'Guest Client',
      client_name: req.user.name || 'Guest Client',
    };

    // Remove old snake_case keys so Prisma doesn't crash on unknown args
    delete req.body.customer_id;
    delete req.body.vendor_id;
    delete req.body.company_id;

    const newOrder = await orderService.createOrder(req.body, req.user.id, tenantIdToUse);
    sendResponse(res, 201, 'Order created successfully', newOrder);
  } catch (error) {
    next(error);
  }
};

export const getOrders = async (req, res, next) => {
  try {
    const rawRole = typeof req.user?.role === 'string' ? req.user.role : (req.user?.role?.name || req.user?.roleName || '');
    const roleName = String(rawRole).toUpperCase();
    const userTenant = req.user?.tenantId ? Number(req.user.tenantId) : 1;
    const isSuperAdmin = ['SUPER_ADMIN', 'SUPERADMIN'].includes(roleName);
    const isHQStaff = ['SUPER_ADMIN', 'SUPERADMIN', 'ADMIN', 'OPERATIONS', 'LOGISTICS', 'CONCIERGE', 'STAFF', 'PROCUREMENT', 'INVENTORY'].includes(roleName) && userTenant === 1;
    const isCustomerRole = ['INDIVIDUAL_CLIENT', 'CUSTOMER'].includes(roleName);
    const isClientRole = ['BUSINESS_CLIENT', 'CLIENT'].includes(roleName);
    const isMerchantRole = ['MERCHANT', 'VENDOR'].includes(roleName);
    const isChauffeurQuery = String(req.query.orderType || '').toUpperCase() === 'CHAUFFEUR';

    // Multi-tenant isolation:
    // - Only Super Admin can query cross-tenant with ?allTenants=true
    // - HQ Staff (tenant 1): strictly see Tenant 1 HQ orders by default, UNLESS explicitly drilling down with ?tenantId=X
    // - SaaS Admin / SaaS users (tenant > 1): strictly see their own tenant's orders
    const tenantIdToFilter = (isSuperAdmin && req.query.allTenants === 'true')
      ? null
      : (isHQStaff
          ? (req.query.tenantId ? Number(req.query.tenantId) : 1)
          : resolveTenantId(req));

    if (isMerchantRole) {
      const vendorRec = req.user.email
        ? await prisma.vendor.findFirst({ where: { email: req.user.email }, select: { id: true } })
        : null;
      req.query.vendorId = vendorRec ? vendorRec.id : -1;
    } else if (isCustomerRole) {
      let resolvedClientId = req.user.clientId;
      if (!resolvedClientId) {
        const clientRec = (req.user.email && req.user.tenantId && req.user.tenantId !== 1
          ? await prisma.client.findFirst({ where: { email: req.user.email, tenantId: req.user.tenantId }, select: { id: true } })
          : null) || (req.user.email ? await prisma.client.findFirst({ where: { email: req.user.email }, select: { id: true } }) : null)
          || (req.user.name ? await prisma.client.findFirst({ where: { companyName: req.user.name }, select: { id: true } }) : null);
        if (clientRec) resolvedClientId = clientRec.id;
      }
      // Always enforce user-scoped filtering for customer accounts
      req.query.user_id = req.user.id;
      req.query.customer_email = req.user.email;
      if (req.user.name || req.user.companyName) {
        req.query.customer_name = req.user.name || req.user.companyName;
      }
      if (resolvedClientId) {
        req.query.clientId = resolvedClientId;
      }
    } else if (isClientRole) {
      let resolvedClientId = req.user.clientId;
      if (!resolvedClientId) {
        const clientRec = (req.user.email ? await prisma.client.findFirst({ where: { email: req.user.email }, select: { id: true } }) : null)
          || (req.user.name ? await prisma.client.findFirst({ where: { companyName: req.user.name }, select: { id: true } }) : null);
        if (clientRec) resolvedClientId = clientRec.id;
      }
      if (resolvedClientId) {
        req.query.clientId = resolvedClientId;
      } else {
        req.query.clientId = -1;
      }
    }

    const result = await orderService.getOrders(tenantIdToFilter, req.query);
    sendResponse(res, 200, 'Orders fetched successfully', result);
  } catch (error) {
    next(error);
  }
};

export const getOrderById = async (req, res, next) => {
  try {
    const rawRole = req.user.role?.name || req.user.role || '';
    const roleName = String(rawRole).toUpperCase();
    const userTenant = req.user?.tenantId ? Number(req.user.tenantId) : 1;
    const isHQStaff = ['SUPER_ADMIN', 'SUPERADMIN', 'ADMIN', 'OPERATIONS', 'LOGISTICS', 'CONCIERGE', 'STAFF', 'PROCUREMENT', 'INVENTORY'].includes(roleName) && userTenant === 1;
    const tenantIdToFilter = isHQStaff ? null : resolveTenantId(req);
    const paramId = !isNaN(Number(req.params.id)) && Number(req.params.id) > 0 ? Number(req.params.id) : req.params.id;
    const order = await orderService.getOrderById(paramId, tenantIdToFilter);
    sendResponse(res, 200, 'Order fetched successfully', order);
  } catch (error) {
    next(error);
  }
};

export const updateOrderStatus = async (req, res, next) => {
  try {
    const { status, remarks } = req.body;
    const rawRole = req.user.role?.name || req.user.role || '';
    const roleName = String(rawRole).toUpperCase();
    const isStaffOrAdmin = ['SUPER_ADMIN', 'SUPERADMIN', 'ADMIN', 'OPERATIONS', 'LOGISTICS', 'CONCIERGE', 'SAAS_CLIENT', 'BUSINESS_CLIENT', 'STAFF'].includes(roleName);
    const tenantIdToFilter = isStaffOrAdmin ? null : resolveTenantId(req);
    const paramId = !isNaN(Number(req.params.id)) && Number(req.params.id) > 0 ? Number(req.params.id) : req.params.id;
    const updatedOrder = await orderService.updateOrderStatus(
      paramId,
      status,
      tenantIdToFilter,
      req.user.id,
      remarks || null,
      roleName
    );
    sendResponse(res, 200, 'Order status updated successfully', updatedOrder);
  } catch (error) {
    next(error);
  }
};

export const getOrderTimeline = async (req, res, next) => {
  try {
    const rawRole = req.user.role?.name || req.user.role || '';
    const roleName = String(rawRole).toUpperCase();
    const isStaffOrAdmin = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'LOGISTICS', 'CONCIERGE', 'SAAS_CLIENT', 'BUSINESS_CLIENT', 'STAFF'].includes(roleName);
    const tenantIdToFilter = isStaffOrAdmin ? null : resolveTenantId(req);
    const order = await orderService.getOrderById(Number(req.params.id), tenantIdToFilter);

    const meta = typeof order.metadata === 'string' ? JSON.parse(order.metadata) : (order.metadata || {});
    const history = Array.isArray(meta.workflowHistory) ? meta.workflowHistory : [];

    // Enrich each entry with the mover's name by looking up userId
    const enriched = await Promise.all(history.map(async (entry) => {
      let moverName = `User #${entry.movedBy}`;
      try {
        const user = await prisma.user.findUnique({
          where: { id: Number(entry.movedBy) },
          select: { name: true, email: true }
        });
        if (user && (user.name || user.email)) {
          moverName = user.name || user.email;
        } else {
          const emp = await prisma.employee.findUnique({
            where: { id: Number(entry.movedBy) },
            select: { firstName: true, lastName: true }
          });
          if (emp) {
            moverName = `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || moverName;
          }
        }
      } catch (_) { }
      return { ...entry, moverName };
    }));

    sendResponse(res, 200, 'Order timeline fetched', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      currentDepartment: meta.currentDepartment || order.status,
      timeline: enriched
    });
  } catch (error) {
    next(error);
  }
};


export const updateOrder = async (req, res, next) => {
  try {
    const rawRole = req.user.role?.name || req.user.role || '';
    const roleName = String(rawRole).toUpperCase();

    // The Logistics department must have read-only access to the original Marketplace order details
    if (roleName === 'LOGISTICS') {
      return sendResponse(res, 403, 'Forbidden: Logistics department has read-only access to order details');
    }

    const isStaffOrAdmin = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'CONCIERGE', 'SAAS_CLIENT', 'BUSINESS_CLIENT', 'STAFF'].includes(roleName);
    const tenantIdToFilter = isStaffOrAdmin ? null : resolveTenantId(req);

    const paramId = !isNaN(Number(req.params.id)) && Number(req.params.id) > 0 ? Number(req.params.id) : req.params.id;
    const updatedOrder = await orderService.updateOrder(paramId, req.body, tenantIdToFilter, req.user.id);
    sendResponse(res, 200, 'Order updated successfully', updatedOrder);
  } catch (error) {
    next(error);
  }
};

export const deleteOrder = async (req, res, next) => {
  try {
    const rawRole = req.user.role?.name || req.user.role || '';
    const roleName = String(rawRole).toUpperCase();
    const isStaffOrAdmin = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'LOGISTICS', 'CONCIERGE', 'SAAS_CLIENT', 'BUSINESS_CLIENT', 'STAFF'].includes(roleName);
    const tenantIdToFilter = isStaffOrAdmin ? null : resolveTenantId(req);
    const clientIdToFilter = ['INDIVIDUAL_CLIENT', 'CUSTOMER'].includes(roleName) ? req.user.clientId : null;

    await orderService.deleteOrder(Number(req.params.id), tenantIdToFilter, clientIdToFilter, req.user.id);
    sendResponse(res, 200, 'Order deleted successfully');
  } catch (error) {
    next(error);
  }
};

export const createProject = async (req, res, next) => {
  try {
    const tenantIdToUse = req.body.tenantId ? Number(req.body.tenantId) : resolveTenantId(req);

    // Resolve client id
    const incomingClientId = req.body.customerId || req.body.customer_id || req.body.companyId || req.body.company_id || req.body.clientUserId || req.body.client_user_id || req.body.clientId;
    const extractedClientId = typeof incomingClientId === 'string' && incomingClientId.includes('_') ? incomingClientId.split('_')[1] : incomingClientId;

    let clientId = extractedClientId && !isNaN(Number(extractedClientId)) ? Number(extractedClientId) : null;

    if (!clientId) {
      const clientName = req.body.client_name || req.body.client || req.body.name || "Default Project Client";
      // Try to find a client with this name
      let client = await prisma.client.findFirst({
        where: { tenantId: tenantIdToUse, companyName: { equals: clientName } }
      });

      if (!client) {
        // Fallback to any client for this tenant
        client = await prisma.client.findFirst({ where: { tenantId: tenantIdToUse } });
      }

      if (!client) {
        // Create a default client
        const clientCode = `CLT-${Date.now().toString().slice(-6)}`;
        client = await prisma.client.create({
          data: {
            tenantId: tenantIdToUse,
            companyName: clientName,
            clientCode,
            contactPerson: "Admin",
            email: `admin-${Date.now()}@example.com`,
            phone: "0000000000",
            status: "active"
          }
        });
      }

      clientId = client.id;
    }

    // Fetch employee creator ID
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    const createdById = employee ? employee.id : 1; // Fallback to 1 if user is not employee

    // Generate unique order number (project code/name)
    const count = await prisma.order.count({ where: { tenantId: tenantIdToUse } });
    const orderNumber = `PRJ-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;

    // Extract metadata
    const metadata = {
      name: req.body.name,
      description: req.body.description,
      startDate: req.body.startDate || req.body.start,
      location: req.body.location,
      delivery_type: req.body.delivery_type || req.body.deliveryType || 'Road',
      client_name: req.body.client_name || req.body.client,
      companyId: req.body.companyId || req.body.company_id,
      customerId: req.body.customerId || req.body.customer_id,
      clientUserId: req.body.clientUserId || req.body.client_user_id
    };

    const project = await prisma.order.create({
      data: {
        tenantId: tenantIdToUse,
        orderNumber,
        clientId,
        createdById,
        status: req.body.status || 'planned',
        orderType: 'Project',
        totalAmount: 0,
        metadata
      }
    });

    // Format for frontend
    const formattedProject = {
      id: project.id,
      name: metadata.name,
      client: metadata.client_name,
      clientId: project.clientId,
      start: metadata.startDate,
      location: metadata.location,
      status: project.status,
      deliveryType: metadata.delivery_type,
      companyId: metadata.companyId || null,
      customerId: metadata.customerId || null,
      clientUserId: metadata.clientUserId || null
    };

    sendResponse(res, 201, 'Project created successfully', formattedProject);
  } catch (error) {
    next(error);
  }
};

export const getProjects = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantId(req);

    const where = {
      orderType: 'Project',
      ...(tenantIdToFilter !== null && { tenantId: tenantIdToFilter })
    };

    const projects = await prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        client: { select: { companyName: true, clientCode: true } },
        items: {
          include: {
            item: { select: { id: true, name: true, sku: true } }
          }
        }
      }
    });

    const formattedProjects = projects.map(project => {
      const metadataObj = typeof project.metadata === 'string' ? JSON.parse(project.metadata) : (project.metadata || {});
      const mappedItems = (project.items && project.items.length > 0)
        ? project.items.map(oi => ({
            id: oi.id,
            itemId: oi.itemId,
            name: oi.item?.name || oi.customName || 'Item',
            qty: Number(oi.quantity || 1),
            price: Number(oi.unitPrice || 0)
          }))
        : (metadataObj.items || []);

      return {
        id: project.id,
        name: metadataObj.name || project.orderNumber,
        client: metadataObj.client_name || project.client?.companyName || 'N/A',
        clientId: project.clientId,
        start: metadataObj.startDate || metadataObj.start || '',
        location: metadataObj.location || '',
        status: project.status,
        fulfilled: ['completed', 'fulfilled'].includes(String(project.status).toLowerCase()),
        deliveryType: metadataObj.delivery_type || metadataObj.deliveryType || 'Road',
        companyId: metadataObj.companyId || null,
        customerId: metadataObj.customerId || null,
        clientUserId: metadataObj.clientUserId || null,
        items: mappedItems
      };
    });

    sendResponse(res, 200, 'Projects fetched successfully', formattedProjects);
  } catch (error) {
    next(error);
  }
};

export const updateProject = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const incomingClientId = req.body.customerId || req.body.customer_id || req.body.companyId || req.body.company_id || req.body.clientUserId || req.body.client_user_id || req.body.clientId;
    const extractedClientId = typeof incomingClientId === 'string' && incomingClientId.includes('_') ? incomingClientId.split('_')[1] : incomingClientId;
    const clientId = extractedClientId && !isNaN(Number(extractedClientId)) ? Number(extractedClientId) : undefined;

    // Fetch existing project to merge metadata
    const existing = await prisma.order.findUnique({ where: { id } });
    if (!existing || existing.orderType !== 'Project') {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }

    const existingMeta = typeof existing.metadata === 'string' ? JSON.parse(existing.metadata) : (existing.metadata || {});

    const metadata = {
      ...existingMeta,
      name: req.body.name || existingMeta.name,
      description: req.body.description || existingMeta.description,
      startDate: req.body.startDate || req.body.start || existingMeta.startDate,
      location: req.body.location || existingMeta.location,
      delivery_type: req.body.delivery_type || req.body.deliveryType || existingMeta.delivery_type,
      client_name: req.body.client_name || req.body.client || existingMeta.client_name,
      companyId: req.body.companyId || req.body.company_id || existingMeta.companyId,
      customerId: req.body.customerId || req.body.customer_id || existingMeta.customerId,
      clientUserId: req.body.clientUserId || req.body.client_user_id || existingMeta.clientUserId
    };

    const updated = await prisma.order.update({
      where: { id },
      data: {
        ...(clientId && { clientId }),
        status: req.body.status || existing.status,
        metadata
      }
    });

    const formatted = {
      id: updated.id,
      name: metadata.name,
      client: metadata.client_name,
      clientId: updated.clientId,
      start: metadata.startDate,
      location: metadata.location,
      status: updated.status,
      deliveryType: metadata.delivery_type,
      companyId: metadata.companyId || null,
      customerId: metadata.customerId || null,
      clientUserId: metadata.clientUserId || null
    };

    sendResponse(res, 200, 'Project updated successfully', formatted);
  } catch (error) {
    next(error);
  }
};

export const deleteProject = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    // Find project
    const existing = await prisma.order.findUnique({ where: { id } });
    if (!existing || existing.orderType !== 'Project') {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }

    // Delete project order
    await prisma.order.delete({ where: { id } });

    sendResponse(res, 200, 'Project archived successfully');
  } catch (error) {
    next(error);
  }
};

export const convertOrderToProject = async (req, res, next) => {
  try {
    const tenantIdToFilter = resolveTenantId(req);
    const orderId = Number(req.params.orderId);

    const project = await orderService.convertOrderToProject(orderId, req.body, tenantIdToFilter, req.user.id);
    sendResponse(res, 201, 'Order converted to Project successfully', project);
  } catch (error) {
    next(error);
  }
};

