import crypto from 'crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import * as userRepository from '../repositories/user.repository.js';
import { config } from '../config/env.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/audit.js';
import { sendEmail } from '../utils/mailer.js';
import prisma from '../config/db.js';
import { getHqTenantId } from '../utils/tenantResolver.js';

export const loginUser = async (email, password, tenantId, ipAddress, userAgent) => {
  const user = await userRepository.findUserByEmailAndTenant(email, tenantId);
  if (user && (user.status?.toLowerCase() === 'pending_approval' || user.status?.toLowerCase() === 'pending')) {
    throw new AppError('Your business account application is pending review. An Account Manager will be assigned upon approval.', 403);
  }
  if (!user || user.status?.toUpperCase() !== 'ACTIVE') {
    throw new AppError('Invalid credentials or inactive user', 401);
  }

  const isMatch = await bcrypt.compare(password, user.password);
  if (!isMatch) {
    throw new AppError('Invalid credentials', 401);
  }

  // Attach client info
  if (user.tenantId) {
    let client = null;
    if (user.email) {
      if (user.tenantId !== 1) {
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
    if (!client && user.tenantId !== 1) {
      client = await prisma.client.findFirst({ where: { tenantId: user.tenantId } });
    }
    if (!client && user.name) {
      client = await prisma.client.findFirst({
        where: { companyName: user.name, ...(user.tenantId !== 1 ? { tenantId: user.tenantId } : {}) }
      });
      if (!client) {
        client = await prisma.client.findFirst({
          where: { companyName: user.name }
        });
      }
    }
    if (client) {
      user.clientId = client.id;
      user.company_id = client.id;
      if (client.tenantId && client.tenantId !== 1 && (!user.tenantId || user.tenantId === 1)) {
        user.tenantId = client.tenantId;
        try {
          await prisma.user.update({
            where: { id: user.id },
            data: { tenantId: client.tenantId }
          });
        } catch (_) { }
      }
    }

    if (user.tenantId && user.tenantId !== 1) {
      try {
        const saasOwner = await prisma.client.findFirst({
          where: { tenantId: user.tenantId, clientType: 'SaaS' },
          select: { id: true, companyName: true, logoUrl: true, clientType: true, tenantId: true }
        }) || await prisma.client.findFirst({
          where: { tenantId: user.tenantId },
          select: { id: true, companyName: true, logoUrl: true, clientType: true, tenantId: true }
        });
        if (saasOwner) {
          user.tenantCompanyName = saasOwner.companyName;
          user.tenantLogoUrl = saasOwner.logoUrl;
        }
      } catch (_) { }
    }
  }

  try {
    const emp = await prisma.employee.findFirst({ where: { userId: user.id } });
    if (emp) {
      user.employeeId = emp.id;
      user.vehicleType = emp.vehicleType || user.vehicleType;
      user.plateNumber = emp.vehiclePlate || user.plateNumber;
    }
  } catch (_) { }

  const token = jwt.sign(
    { id: user.id, email: user.email, roleId: user.roleId, tenantId: user.tenantId },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn }
  );

  const refreshToken = jwt.sign(
    { id: user.id },
    config.jwtRefreshSecret,
    { expiresIn: config.jwtRefreshExpiresIn }
  );

  // Calculate 7 days expiry for DB
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);

  await prisma.refreshToken.create({
    data: {
      token: refreshToken,
      userId: user.id,
      expiresAt
    }
  });

  await logAudit({
    module: 'AUTH',
    action: 'LOGIN',
    description: `User login: ${user.email}`,
    performedBy: user.id
  });

  const roleMenus = await prisma.roleMenu.findMany({
    where: { roleId: user.roleId },
    include: { menu: true }
  });

  const menuPermissions = roleMenus.map(rm => ({
    name: rm.menu.name,
    path: rm.menu.path,
    icon: rm.menu.icon,
    module: rm.menu.module,
    can_view: rm.can_view,
    can_add: rm.can_add,
    can_edit: rm.can_edit,
    can_delete: rm.can_delete
  }));

  return { user, token, refreshToken, menuPermissions };
};

export const refreshToken = async (tokenStr, ipAddress, userAgent) => {
  try {
    const decoded = jwt.verify(tokenStr, config.jwtRefreshSecret);
    const dbToken = await prisma.refreshToken.findUnique({ where: { token: tokenStr } });

    if (!dbToken || dbToken.expiresAt < new Date()) {
      throw new Error();
    }

    const user = await userRepository.findUserById(decoded.id);
    if (!user || user.status?.toUpperCase() !== 'ACTIVE') throw new Error();

    // Revoke old token
    await prisma.refreshToken.delete({ where: { token: tokenStr } });

    // Generate new tokens
    const newToken = jwt.sign(
      { id: user.id, email: user.email, roleId: user.roleId, tenantId: user.tenantId },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn }
    );

    const newRefreshToken = jwt.sign(
      { id: user.id },
      config.jwtRefreshSecret,
      { expiresIn: config.jwtRefreshExpiresIn }
    );

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    await prisma.refreshToken.create({
      data: {
        token: newRefreshToken,
        userId: user.id,
        expiresAt
      }
    });

    return { token: newToken, refreshToken: newRefreshToken };
  } catch (error) {
    throw new AppError('Invalid or expired refresh token', 401);
  }
};

export const logoutUser = async (userId, tokenStr, ipAddress, userAgent) => {
  if (tokenStr) {
    await prisma.refreshToken.deleteMany({ where: { token: tokenStr } });
  }
  await logAudit({
    module: 'AUTH',
    action: 'LOGOUT',
    performedBy: userId
  });
  return true;
};

export const getProfile = async (userId) => {
  const user = await userRepository.findUserById(userId);
  if (!user) throw new AppError('User not found', 404);
  user.password = undefined;

  // Attach client info
  if (user.tenantId) {
    let client = null;
    if (user.email) {
      if (user.tenantId !== 1) {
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
    if (!client && user.tenantId !== 1) {
      client = await prisma.client.findFirst({ where: { tenantId: user.tenantId } });
    }
    if (!client && user.name) {
      client = await prisma.client.findFirst({
        where: { companyName: user.name, ...(user.tenantId !== 1 ? { tenantId: user.tenantId } : {}) }
      });
      if (!client) {
        client = await prisma.client.findFirst({
          where: { companyName: user.name }
        });
      }
    }
    if (client) {
      user.clientId = client.id;
      user.company_id = client.id;
      if (client.tenantId && client.tenantId !== 1 && (!user.tenantId || user.tenantId === 1)) {
        user.tenantId = client.tenantId;
        try {
          await prisma.user.update({
            where: { id: user.id },
            data: { tenantId: client.tenantId }
          });
        } catch (_) { }
      }
    }

    if (user.tenantId && user.tenantId !== 1) {
      try {
        const saasOwner = await prisma.client.findFirst({
          where: { tenantId: user.tenantId, clientType: 'SaaS' },
          select: { id: true, companyName: true, logoUrl: true, clientType: true, tenantId: true }
        }) || await prisma.client.findFirst({
          where: { tenantId: user.tenantId },
          select: { id: true, companyName: true, logoUrl: true, clientType: true, tenantId: true }
        });
        if (saasOwner) {
          user.tenantCompanyName = saasOwner.companyName;
          user.tenantLogoUrl = saasOwner.logoUrl;
        }
      } catch (_) { }
    }
  }

  try {
    const emp = await prisma.employee.findFirst({ where: { userId: user.id } });
    if (emp) {
      user.employeeId = emp.id;
      user.vehicleType = emp.vehicleType || user.vehicleType;
      user.plateNumber = emp.vehiclePlate || user.plateNumber;
    }
  } catch (_) { }

  const roleMenus = await prisma.roleMenu.findMany({
    where: { roleId: user.roleId },
    include: { menu: true }
  });

  const menuPermissions = roleMenus.map(rm => ({
    name: rm.menu.name,
    path: rm.menu.path,
    icon: rm.menu.icon,
    module: rm.menu.module,
    can_view: rm.can_view,
    can_add: rm.can_add,
    can_edit: rm.can_edit,
    can_delete: rm.can_delete
  }));

  user.menuPermissions = menuPermissions;
  return user;
};

export const updateProfile = async (userId, data, tenantId, ipAddress, userAgent) => {
  const payload = {};
  if (data.name !== undefined) payload.name = data.name;
  if (data.fullName !== undefined) payload.name = data.fullName;
  if (data.phone !== undefined) payload.phone = data.phone;
  if (data.avatar !== undefined) payload.avatar = data.avatar;
  if (data.birthday !== undefined) payload.birthday = data.birthday ? new Date(data.birthday) : null;
  if (data.nibNumber !== undefined) payload.nibNumber = data.nibNumber || null;
  if (data.bankingInfo !== undefined) {
    const current = await prisma.user.findUnique({ where: { id: userId }, select: { bankingInfo: true } });
    const prevBank = (current?.bankingInfo && typeof current.bankingInfo === 'object') ? current.bankingInfo : {};
    payload.bankingInfo = { ...prevBank, ...(data.bankingInfo || {}) };
  }

  if (data.password) {
    payload.password = await bcrypt.hash(data.password, 10);
  }

  const updated = await userRepository.updateUser(userId, payload);
  updated.password = undefined;

  const empUpdates = {};
  if (data.vehicleType !== undefined) empUpdates.vehicleType = data.vehicleType || null;
  if (data.plateNumber !== undefined) empUpdates.vehiclePlate = data.plateNumber || null;
  if (data.phone !== undefined) empUpdates.phone = data.phone || null;
  if (payload.name !== undefined) {
    empUpdates.firstName = payload.name.split(' ')[0] || payload.name;
    empUpdates.lastName = payload.name.split(' ').slice(1).join(' ') || '';
  }
  if (Object.keys(empUpdates).length > 0) {
    await prisma.employee.updateMany({ where: { userId }, data: empUpdates }).catch(() => {});
  }
  const emp = await prisma.employee.findFirst({ where: { userId } });
  if (emp) {
    updated.employeeId = emp.id;
    updated.vehicleType = emp.vehicleType || updated.vehicleType;
    updated.plateNumber = emp.vehiclePlate || updated.plateNumber;
  }

  await logAudit({
    module: 'AUTH',
    action: 'UPDATE_PROFILE',
    description: 'Updated user profile',
    newValue: payload,
    performedBy: userId
  });
  return updated;
};

export const changePassword = async (userId, tenantId, currentPassword, newPassword, ipAddress, userAgent) => {
  const user = await userRepository.findUserById(userId);
  if (!user) throw new AppError('User not found', 404);

  const isMatch = await bcrypt.compare(currentPassword, user.password);
  if (!isMatch) throw new AppError('Incorrect current password', 400);

  const hashedPassword = await bcrypt.hash(newPassword, 10);
  await userRepository.updateUser(userId, { password: hashedPassword });

  await logAudit({
    module: 'AUTH',
    action: 'CHANGE_PASSWORD',
    description: 'Changed password',
    performedBy: userId
  });

  return true;
};

export const forgotPassword = async (email, tenantId) => {
  const user = await userRepository.findUserByEmailAndTenant(email, tenantId);
  if (!user) throw new AppError('User not found', 404);

  // Generate Reset Token
  const resetToken = crypto.randomBytes(32).toString('hex');
  const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');

  const resetTokenExpiry = new Date();
  resetTokenExpiry.setMinutes(resetTokenExpiry.getMinutes() + 10); // 10 minutes

  await userRepository.updateUser(user.id, {
    resetToken: hashedToken,
    resetTokenExpiry
  });

  // Send Email
  const resetUrl = `http://localhost:3000/reset-password/${resetToken}`;
  const message = `You requested a password reset. Please go to this link to reset your password:\n\n${resetUrl}\n\nIf you did not request this, please ignore this email.`;

  await sendEmail(user.email, 'Zanezion Password Reset', message);

  await logAudit({
    module: 'AUTH',
    action: 'FORGOT_PASSWORD',
    description: `Password reset requested for ${user.email}`,
    performedBy: user.id
  });

  return 'Password reset link sent to email';
};

export const resetPassword = async (token, newPassword) => {
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  // Find user by token
  const user = await prisma.user.findFirst({
    where: {
      resetToken: hashedToken,
      resetTokenExpiry: { gt: new Date() }
    }
  });

  if (!user) {
    throw new AppError('Token is invalid or has expired', 400);
  }

  const hashedPassword = await bcrypt.hash(newPassword, 10);

  await userRepository.updateUser(user.id, {
    password: hashedPassword,
    resetToken: null,
    resetTokenExpiry: null
  });

  // Cleanup all active refresh tokens for security
  await prisma.refreshToken.deleteMany({ where: { userId: user.id } });

  await logAudit({
    module: 'AUTH',
    action: 'RESET_PASSWORD',
    description: `Password successfully reset for ${user.email}`,
    performedBy: user.id
  });

  return true;
};

export const signupUser = async (data, file) => {
  const { name, email, password, phone, accountType, role, companyName } = data;

  const roleMap = {
    customer: 'CUSTOMER',
    client: 'BUSINESS_CLIENT',
    saas_client: 'SAAS_CLIENT'
  };
  const dbRoleName = roleMap[role] || 'CUSTOMER';

  const roleRecord = await prisma.role.findUnique({ where: { name: dbRoleName } });
  if (!roleRecord) {
    throw new AppError(`Role ${dbRoleName} not found`, 400);
  }

  const existingUser = await prisma.user.findFirst({ where: { email } });
  if (existingUser) {
    throw new AppError('Email is already in use', 400);
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const hqTenantId = await getHqTenantId();

  const isPersonalSignup = (
    accountType?.toLowerCase() === 'personal' ||
    role?.toLowerCase() === 'customer' ||
    dbRoleName === 'CUSTOMER'
  );

  if (isPersonalSignup) {
    const user = await prisma.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        phone,
        roleId: roleRecord.id,
        tenantId: hqTenantId,
        status: 'active'
      }
    });

    await prisma.client.create({
      data: {
        tenantId: hqTenantId,
        clientCode: `CLT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        companyName: name,
        contactPerson: name,
        email,
        phone: phone || '',
        clientType: 'Personal',
        plan: 'Free',
        source: 'Website',
        status: 'active'
      }
    });

    return user;
  }

  const isBusinessSignup = (
    accountType?.toLowerCase() === 'business' ||
    role?.toLowerCase() === 'client' ||
    role?.toLowerCase() === 'business_client' ||
    dbRoleName === 'BUSINESS_CLIENT'
  );

  if (isBusinessSignup) {
    const user = await prisma.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        phone,
        roleId: roleRecord.id,
        tenantId: hqTenantId,
        status: 'pending_approval'
      }
    });

    await prisma.client.create({
      data: {
        tenantId: hqTenantId,
        clientCode: `CLT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        companyName: companyName || name,
        contactPerson: name,
        email,
        phone: phone || '',
        clientType: 'Business',
        plan: 'Enterprise',
        source: file ? file.filename : 'Website',
        status: 'pending_approval'
      }
    });

    return user;
  }

  const org = await prisma.organization.create({
    data: {
      name: companyName || name,
      email,
      phone
    }
  });

  const isPendingApproval = (accountType === 'saas' || accountType === 'business');
  const tenantCode = `TENANT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const tenant = await prisma.tenant.create({
    data: {
      organizationId: org.id,
      tenantCode,
      status: isPendingApproval ? 'pending_approval' : 'active'
    }
  });

  const user = await prisma.user.create({
    data: {
      name,
      email,
      password: hashedPassword,
      phone,
      roleId: roleRecord.id,
      tenantId: tenant.id,
      status: isPendingApproval ? 'pending_approval' : 'active'
    }
  });

  await prisma.client.create({
    data: {
      tenantId: tenant.id,
      clientCode: `CLT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      companyName: companyName || name,
      contactPerson: name,
      email,
      phone: phone || '',
      clientType: accountType === 'saas' ? 'SaaS' : 'Business',
      source: file ? file.filename : null,
      status: isPendingApproval ? 'pending_approval' : 'active'
    }
  });

  return user;
};

export const registerStaff = async (data, files) => {
  const { name, email, password, phone, employment_status, birthday, bank_name, account_number, routing_number, nib_number } = data;

  if (birthday) {
    const birthStr = String(birthday).trim().split('T')[0];
    const parts = birthStr.split('-').map(Number);
    const birthDate = (parts.length === 3 && !parts.some(n => Number.isNaN(n)))
      ? new Date(parts[0], parts[1] - 1, parts[2])
      : new Date(birthday);

    if (isNaN(birthDate.getTime())) {
      throw new AppError('Invalid birthday format', 400);
    }
    const today = new Date();
    if (birthDate > today) {
      throw new AppError('Date of birth cannot be in the future', 400);
    }
    let age = today.getFullYear() - birthDate.getFullYear();
    const m = today.getMonth() - birthDate.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) {
      age--;
    }
    if (age < 18) {
      throw new AppError('Staff member must be at least 18 years old', 400);
    }
  }

  const roleRecord = await prisma.role.findUnique({ where: { name: 'STAFF' } });
  if (!roleRecord) {
    throw new AppError('Role STAFF not found in system', 400);
  }

  const existingUser = await prisma.user.findFirst({ where: { email } });
  if (existingUser) {
    throw new AppError('Email is already in use', 400);
  }

  const hashedPassword = await bcrypt.hash(password, 10);

  // Use a transaction to ensure both User and Employee are created together
  const user = await prisma.$transaction(async (tx) => {
    const passportFile = files?.passport?.[0]?.filename;
    const licenseFile = files?.license?.[0]?.filename;
    const nibFile = files?.nib_doc?.[0]?.filename;
    const profilePicFile = files?.profile_pic?.[0]?.filename;
    const policeRecordFile = files?.police_record?.[0]?.filename;
    const vehicleRegFile = files?.vehicle_registration?.[0]?.filename;
    const insuranceFile = files?.insurance?.[0]?.filename;

    const driverDocs = {
      ...(passportFile ? { passport: `/uploads/${passportFile}` } : {}),
      ...(nibFile ? { nib_card: `/uploads/${nibFile}` } : {}),
      ...(policeRecordFile ? { police_record: `/uploads/${policeRecordFile}` } : {}),
      ...(licenseFile ? { drivers_license: `/uploads/${licenseFile}` } : {}),
      ...(vehicleRegFile ? { vehicle_registration: `/uploads/${vehicleRegFile}` } : {}),
      ...(insuranceFile ? { insurance: `/uploads/${insuranceFile}` } : {}),
      ...(profilePicFile ? { profile_photo: `/uploads/${profilePicFile}` } : {}),
    };

    const bankingInfoData = (bank_name || account_number || Object.keys(driverDocs).length > 0) ? {
      bank: bank_name || '',
      account: account_number || '',
      routing: routing_number || '',
      method: 'Direct Deposit',
      driverDocs,
    } : null;

    const newUser = await tx.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        phone,
        roleId: roleRecord.id,
        tenantId: 1, // Default HQ tenant for staff registrations
        status: 'pending', // Staff approval flow
        birthday: birthday ? new Date(birthday) : null,
        nibNumber: nib_number || null,
        employmentStatus: employment_status || 'Full Time',
        bankingInfo: bankingInfoData,
        hasPassport: !!passportFile,
        hasLicense: !!licenseFile,
        hasNIB: !!nibFile,
        hasProfilePic: !!profilePicFile,
        passportUrl: passportFile ? `/uploads/${passportFile}` : null,
        licenseUrl: licenseFile ? `/uploads/${licenseFile}` : null,
        nibUrl: nibFile ? `/uploads/${nibFile}` : null,
        avatar: profilePicFile ? `/uploads/${profilePicFile}` : null
      }
    });

    let dept = await tx.department.findFirst({ where: { tenantId: 1 } });
    if (!dept) {
      dept = await tx.department.create({ data: { tenantId: 1, name: 'Operations', status: 'active' } });
    }
    let desig = await tx.designation.findFirst({ where: { tenantId: 1 } });
    if (!desig) {
      desig = await tx.designation.create({ data: { tenantId: 1, name: 'Driver', status: 'active' } });
    }

    await tx.employee.create({
      data: {
        userId: newUser.id,
        tenantId: 1,
        employeeCode: employment_status === 'independent_driver' ? `DRV-${newUser.id}` : `EMP-${newUser.id}`,
        firstName: name.split(' ')[0] || name,
        lastName: name.split(' ').slice(1).join(' ') || '',
        phone: phone || null,
        departmentId: dept.id,
        designationId: desig.id,
        joiningDate: new Date(),
        vehicleType: data.vehicleType || null,
        vehiclePlate: data.plateNumber || null,
        status: 'pending',
      }
    });

    return newUser;
  });

  await logAudit({
    module: 'AUTH',
    action: 'STAFF_REGISTER',
    description: `Staff registered: ${email}`,
    performedBy: user.id
  });

  return user;
};

export const updateDriverAvailability = async (userId, isOnline) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError('User not found', 404);
  const currentBanking = (user.bankingInfo && typeof user.bankingInfo === 'object') ? user.bankingInfo : {};
  const nextBanking = {
    ...currentBanking,
    isOnline: Boolean(isOnline),
    lastAvailabilityAt: new Date().toISOString(),
  };
  await prisma.user.update({
    where: { id: userId },
    data: { bankingInfo: nextBanking },
  });
  return { isOnline: Boolean(isOnline) };
};

export const registerDriverPushToken = async (userId, pushToken, platform = 'unknown') => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError('User not found', 404);
  const currentBanking = (user.bankingInfo && typeof user.bankingInfo === 'object') ? user.bankingInfo : {};
  const nextBanking = {
    ...currentBanking,
    expoPushToken: pushToken,
    pushPlatform: platform,
    pushUpdatedAt: new Date().toISOString(),
  };
  await prisma.user.update({
    where: { id: userId },
    data: { bankingInfo: nextBanking },
  });
  return { registered: true };
};

export const uploadDriverDocument = async (userId, docType, file) => {
  if (!file) throw new AppError('Document file is required', 400);
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError('User not found', 404);

  const fileUrl = `/uploads/${file.filename}`;
  const currentBanking = (user.bankingInfo && typeof user.bankingInfo === 'object') ? user.bankingInfo : {};
  const extraDocs = (currentBanking.extraDocs && typeof currentBanking.extraDocs === 'object') ? currentBanking.extraDocs : {};
  extraDocs[docType] = fileUrl;

  const userUpdateData = {
    bankingInfo: { ...currentBanking, extraDocs },
  };
  if (docType === 'passport') {
    userUpdateData.hasPassport = true;
    userUpdateData.passportUrl = fileUrl;
  } else if (docType === 'drivers_license' || docType === 'license') {
    userUpdateData.hasLicense = true;
    userUpdateData.licenseUrl = fileUrl;
  } else if (docType === 'nib_card' || docType === 'nib_doc') {
    userUpdateData.hasNIB = true;
    userUpdateData.nibUrl = fileUrl;
  } else if (docType === 'profile_photo' || docType === 'profile_pic') {
    userUpdateData.hasProfilePic = true;
    userUpdateData.avatar = fileUrl;
  }

  await prisma.user.update({
    where: { id: userId },
    data: userUpdateData,
  });

  const employee = await prisma.employee.findFirst({ where: { userId } });
  if (employee) {
    const existingDoc = await prisma.employeeDocument.findFirst({
      where: { employeeId: employee.id, documentType: docType },
    });
    if (existingDoc) {
      await prisma.employeeDocument.update({
        where: { id: existingDoc.id },
        data: { filePath: fileUrl, verificationStatus: 'pending' },
      });
    } else {
      await prisma.employeeDocument.create({
        data: {
          tenantId: employee.tenantId || user.tenantId || 1,
          employeeId: employee.id,
          documentType: docType,
          filePath: fileUrl,
          verificationStatus: 'pending',
        },
      });
    }
  }

  return {
    documentType: docType,
    filePath: fileUrl,
    verificationStatus: 'pending',
  };
};
