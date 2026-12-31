import jwt from 'jsonwebtoken';
import { sendResponse } from '../utils/response.js';
import { config } from '../config/env.js';
import prisma from '../config/db.js';

const MENU_NAME_MAPPING = {
  'ORDERS': 'Orders',
  'PROJECTS': 'Projects',
  'MISSIONS': 'Missions',
  'DELIVERIES': 'Deliveries',
  'USERS': 'Personnel',
  'ROLES': 'Security',
  'PERMISSIONS': 'Security',
  'INVOICES': 'Invoices',
  'CLIENTS': 'Clients',
  'ITEMS': 'Inventory',
  'WAREHOUSES': 'Warehouses',
  'STOCK': 'Inventory',
  'GRN': 'Warehouses',
  'VENDORS': 'Vendors',
  'PURCHASE_REQUESTS': 'Purchase Requests',
  'QUOTATIONS': 'Quotes',
  'PURCHASE_ORDERS': 'Purchase Orders',
  'RFQS': 'Quotes',
  'PAYMENTS': 'Payments',
  'RECEIPTS': 'Payments',
  'PLANS': 'Plans',
  'SETTINGS': 'Settings',
  'TENANTS': 'Tenants',
  'SUBSCRIPTIONS': 'Subscriptions',
  'ORGANIZATIONS': 'Organizations',
  'DEPARTMENTS': 'Personnel',
  'DESIGNATIONS': 'Personnel',
  'EMPLOYEES': 'Personnel',
  'EMPLOYEE_DOCUMENTS': 'Personnel',
  'SUPPORT': 'Support',
  'CONCIERGE': 'Concierge',
  'TRACKING': 'Logistics',
  'PAYROLL': 'Payroll'
};

// Fast In-Memory User & RBAC Cache (45-second TTL) to eliminate repetitive overseas DB round-trips
const userCache = new Map();
const roleMenuCache = new Map();
const CACHE_TTL_MS = 45000;

export const clearAuthCache = () => {
  userCache.clear();
  roleMenuCache.clear();
};

export const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    let token = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (req.headers['x-access-token']) {
      token = req.headers['x-access-token'];
    } else if (req.query?.token) {
      token = req.query.token;
    }

    if (!token) {
      return sendResponse(res, 401, 'Authentication required');
    }

    const decoded = jwt.verify(token, config.jwtSecret);

    // Check fast cache first
    const cached = userCache.get(decoded.id);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
      req.user = cached.user;
      return next();
    }

    // Verify user exists and fetch role from DB
    const user = await prisma.user.findFirst({
      where: { id: decoded.id, deletedAt: null },
      include: { role: true }
    });

    if (!user) {
      userCache.delete(decoded.id);
      return sendResponse(res, 401, 'User no longer exists');
    }

    let client = null;
    if (user.email) {
      // First try exact email within user's tenant if non-HQ
      if (user.tenantId && user.tenantId !== 1) {
        client = await prisma.client.findFirst({
          where: { email: user.email, tenantId: user.tenantId }
        });
      }
      if (!client) {
        client = await prisma.client.findFirst({
          where: { email: user.email }
        });
      }
    }
    if (!client && user.tenantId && user.tenantId !== 1) {
      // Only for non-HQ dedicated tenant users
      client = await prisma.client.findFirst({ where: { tenantId: user.tenantId } });
    }
    if (!client && user.name) {
      client = await prisma.client.findFirst({
        where: { companyName: user.name }
      });
    }
    if (client) {
      user.clientId = client.id;
      user.company_id = client.id;
      if (client.tenantId && client.tenantId !== 1 && (!user.tenantId || user.tenantId === 1)) {
        user.tenantId = client.tenantId;
      }
    }

    userCache.set(decoded.id, { user, timestamp: Date.now() });
    req.user = user;
    next();
  } catch (error) {
    return sendResponse(res, 401, 'Invalid or expired token');
  }
};

export const authorize = (allowedRoles) => {
  return async (req, res, next) => {
    try {
      const userRole = req.user.role;

      if (!userRole || !allowedRoles.includes(userRole.name)) {
        return sendResponse(res, 403, 'Forbidden: You do not have the required role');
      }

      next();
    } catch (error) {
      return sendResponse(res, 500, 'Error authorizing user');
    }
  };
};

export const requireSuperAdmin = async (req, res, next) => {
  try {
    const roleName = req.user.role?.name || 'UNKNOWN';
    const isSuperAdmin = roleName === 'SUPER_ADMIN' || roleName === 'superadmin';

    if (!isSuperAdmin) {
      console.log(`[RBAC] Role: ${roleName} | Route: SUPER_ADMIN_ONLY | Result: DENIED`);
      return sendResponse(res, 403, 'Forbidden: Super Admin access required');
    }

    console.log(`[RBAC] Role: ${roleName} | Route: SUPER_ADMIN_ONLY | Result: ALLOWED`);
    next();
  } catch (error) {
    console.error(`[RBAC Error]`, error);
    return sendResponse(res, 500, 'Error checking permissions');
  }
};

export const checkPermission = (routeIdentifier, action) => {
  return async (req, res, next) => {
    try {
      const { roleId } = req.user;
      const roleName = req.user.role?.name || 'UNKNOWN';

      const implicitModules = ['NOTIFICATIONS', 'PROFILE', 'AUTH', 'SYSTEM'];
      if (implicitModules.includes(routeIdentifier)) {
        console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: ${action} | Result: ALLOWED (Implicit)`);
        return next();
      }

      const roleNameLower = roleName.toLowerCase();
      if (['merchant', 'vendor'].includes(roleNameLower) && (
        (routeIdentifier === 'ORDERS' && ['READ', 'UPDATE'].includes(action)) ||
        (routeIdentifier === 'SUPPORT' && ['READ', 'CREATE'].includes(action))
      )) {
        return next();
      }
      console.log(`[RBAC] DEBUG: Role=${roleName}, Route=${routeIdentifier}, Action=${action}`);

      // --- RBAC SPECIFIC FOR INVENTORY, VENDORS, WAREHOUSES, STOCK ---
      // Full CRUD: Admin and SaaS Client ONLY.
      // Read-Only: Procurement, Inventory, Logistics, Customer, and all other portals.
      const rbacRestrictedModules = ['ITEMS', 'STOCK', 'VENDORS', 'WAREHOUSES'];
      if (rbacRestrictedModules.includes(routeIdentifier)) {
        if (action === 'READ') {
          console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: READ | Result: ALLOWED (Read-Only Access)`);
          return next();
        }

        const allowedWriteRoles = ['super_admin', 'superadmin', 'admin', 'saas_client', 'saas client', 'business_client', 'business client', 'client', 'inventory', 'inventory_manager', 'inventory manager', 'merchant', 'vendor'];
        const isAllowedWrite = allowedWriteRoles.includes(roleNameLower);

        if (!isAllowedWrite) {
          console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: ${action} | Result: DENIED (Restricted to Admin and SaaS Client)`);
          return sendResponse(res, 403, 'Forbidden: Insufficient permissions for Inventory, Vendor, or Warehouse modifications');
        }

        return next();
      }

      // Explicit read-only constraint for Logistics Department on Orders
      if (roleNameLower === 'logistics' && routeIdentifier === 'ORDERS' && ['CREATE', 'UPDATE', 'DELETE'].includes(action)) {
        console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: ${action} | Result: FORBIDDEN (Logistics Read-Only on Orders)`);
        return sendResponse(res, 403, 'Forbidden: Logistics department has read-only access to order details');
      }

      const isCustomerOrStaff = ['business_client', 'business client', 'individual_client', 'individual client', 'unknown', 'guest', 'client', 'saas_client', 'saas client', 'customer', 'concierge', 'staff', 'operations', 'logistics', 'procurement', 'inventory', 'admin', 'super_admin', 'superadmin'].includes(roleNameLower) || roleNameLower.includes('concierge') || roleNameLower.includes('staff') || roleNameLower.includes('admin');
      if (isCustomerOrStaff && action === 'READ' && ['ORDERS', 'CLIENTS', 'USERS', 'VENDORS', 'DELIVERIES', 'WAREHOUSES', 'INVOICES', 'PURCHASE_REQUESTS', 'QUOTATIONS', 'RFQS', 'PURCHASE_ORDERS', 'ITEMS', 'STOCK', 'PLANS', 'TRACKING', 'MISSIONS', 'ROUTES', 'URGENT', 'SUPPORT', 'CONCIERGE', 'ROLES', 'PROJECTS', 'DEPARTMENTS', 'DESIGNATIONS'].includes(routeIdentifier)) {
        console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: READ | Result: ALLOWED (Staff/Customer Bypass)`);
        return next();
      }

      if (isCustomerOrStaff && ['CREATE', 'UPDATE', 'DELETE', 'ADJUST', 'TRANSFER', 'APPROVE', 'MANAGE'].includes(action) && ['ORDERS', 'SUPPORT', 'CONCIERGE', 'DELIVERIES', 'TRACKING', 'STOCK', 'WAREHOUSES', 'PURCHASE_ORDERS', 'PURCHASE_REQUESTS', 'USERS', 'CLIENTS', 'PROJECTS', 'INVOICES', 'PAYMENTS', 'RFQS', 'QUOTATIONS'].includes(routeIdentifier)) {
        console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: ${action} | Result: ALLOWED (Customer Action Bypass)`);
        return next();
      }

      const mappedMenuName = MENU_NAME_MAPPING[routeIdentifier];
      let hasAccess = false;

      if (mappedMenuName) {
        const cacheKey = `${roleId}_${mappedMenuName}`;
        const cachedRM = roleMenuCache.get(cacheKey);
        let roleMenu = null;

        if (cachedRM && (Date.now() - cachedRM.timestamp < CACHE_TTL_MS)) {
          roleMenu = cachedRM.data;
        } else {
          roleMenu = await prisma.roleMenu.findFirst({
            where: {
              roleId,
              menu: { name: mappedMenuName }
            }
          });
          roleMenuCache.set(cacheKey, { data: roleMenu, timestamp: Date.now() });
        }

        if (roleMenu) {
          switch (action) {
            case 'READ': hasAccess = roleMenu.can_view; break;
            case 'CREATE': hasAccess = roleMenu.can_add; break;
            case 'UPDATE': hasAccess = roleMenu.can_edit; break;
            case 'DELETE': hasAccess = roleMenu.can_delete; break;
            case 'MANAGE': hasAccess = roleMenu.can_edit || roleMenu.can_add; break;
            case 'APPROVE': hasAccess = roleMenu.can_edit; break;
            default: hasAccess = roleMenu.can_edit; break; // ADJUST, TRANSFER, ASSIGN_PERMISSIONS etc.
          }
        }
      }

      const isSuperAdmin = roleName === 'SUPER_ADMIN' || roleName === 'superadmin';

      if (!hasAccess && !isSuperAdmin) {
        // Implicit bypass for internal staff roles for core operational workflows
        const staffRoles = ['admin', 'operations', 'procurement', 'logistics', 'inventory', 'concierge', 'staff', 'saas_client', 'saas client'];
        const isStaff = staffRoles.some(r => roleName.toLowerCase().includes(r));

        const operationalRoutes = [
          'ORDERS', 'PROJECTS', 'MISSIONS', 'DELIVERIES', 'INVOICES',
          'VENDORS', 'CLIENTS', 'USERS', 'WAREHOUSES', 'ITEMS', 'STOCK', 'GRN',
          'PURCHASE_REQUESTS', 'QUOTATIONS', 'RFQS', 'PURCHASE_ORDERS',
          'TRACKING', 'ROUTES', 'URGENT', 'SUPPORT', 'CONCIERGE', 'PAYROLL'
        ];

        if (action === 'READ' && [...operationalRoutes, 'ROLES'].includes(routeIdentifier) && isStaff) {
          console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: ${action} | Result: ALLOWED (Staff Lookup Bypass)`);
          return next();
        }

        if (['CREATE', 'UPDATE', 'DELETE', 'MANAGE', 'ADJUST', 'TRANSFER', 'APPROVE', 'COMPLETE'].includes(action) && operationalRoutes.includes(routeIdentifier) && isStaff) {
          console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Action: ${action} | Result: ALLOWED (Staff Operational Bypass)`);
          return next();
        }

        console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Mapped Menu: ${mappedMenuName || 'UNMAPPED'} | Action: ${action} | Result: DENIED`);
        return sendResponse(res, 403, 'Forbidden: Insufficient permissions for this action');
      }

      const resultStr = isSuperAdmin && !hasAccess ? 'ALLOWED (Super Admin Bypass)' : 'ALLOWED';
      console.log(`[RBAC] Role: ${roleName} | Route: ${routeIdentifier} | Mapped Menu: ${mappedMenuName || 'UNMAPPED'} | Action: ${action} | Result: ${resultStr}`);

      next();
    } catch (error) {
      console.error(`[RBAC Error]`, error);
      return sendResponse(res, 500, 'Error checking permissions');
    }
  };
};
