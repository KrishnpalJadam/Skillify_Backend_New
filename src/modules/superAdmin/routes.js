import { Router } from "express";
import bcrypt from "bcryptjs";
import { prisma } from "../../lib/prisma.js";
import { requireAuth, requireSystemRole } from "../../middlewares/rbac.js";
import { validate, schemas } from "../../middlewares/validate.js";
import { defaultOwnerPermissions } from "../../lib/permissions.js";
import { approveDemoLead, resendDemoInvite } from "../../lib/demoInvites.js";
import { convertDemoToPaid, sendTrialReminder } from "../../lib/subscriptionLifecycle.js";
import { runExpiredDemoCleanup } from "../../lib/trialCleanup.js";
import { asyncHandler } from "../../lib/async-handler.js";
import { createAuditLog } from "../../lib/phase4.js";

export const superAdminRouter = Router();
superAdminRouter.use(requireAuth, requireSystemRole("SUPER_ADMIN"));

const toAmount = (value) => Number(value || 0);
const toDate = (value) => (value ? new Date(value) : null);
const defaultFeatureFlags = {
  pos: true,
  appointments: false,
  inventory: false,
  crm: true,
  campaigns: false,
  campaignTemplates: false,
  campaignAnalytics: false,
  ecommerce: false,
  digitalCatalog: false,
  catalogAnalytics: false,
  feedback: false,
  reports: true,
  memberships: false,
  packages: false,
  loyalty: false,
  couponsGiftCards: false,
  whatsapp: false,
  enquiries: false,
  expenses: false,
  attendance: false,
  leaves: false,
  customerPortal: false,
  publicCatalog: true,
  onlineOrders: false,
  messageTemplates: false,
  notifications: true,
  auditLogs: true,
  advancedReports: true
};
const fullFeatureFlags = (featureFlags) => ({ ...defaultFeatureFlags, ...(featureFlags || {}) });

superAdminRouter.get("/dashboard", asyncHandler(async (req, res) => {
  const period = String(req.query.period || "month");
  const now = new Date();
  const start = new Date(now);
  if (period === "today") {
    start.setHours(0, 0, 0, 0);
  } else if (period === "year") {
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
  } else {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
  }

  const [totalSalons, activeSalons, trialSalons, expiredSalons, suspendedSalons, demoLeadsCount, plans, subscriptions, recentSalons, recentPayments, supportTicketsCount] = await Promise.all([
    prisma.salon.count(),
    prisma.salon.count({ where: { status: "ACTIVE" } }),
    prisma.salon.count({ where: { status: "TRIAL" } }),
    prisma.salon.count({ where: { status: "EXPIRED" } }),
    prisma.salon.count({ where: { status: "SUSPENDED" } }),
    prisma.demoLead.count(),
    prisma.plan.findMany(),
    prisma.subscription.findMany({ include: { plan: true, salon: true } }),
    prisma.salon.findMany({ take: 5, orderBy: { createdAt: "desc" } }),
    prisma.payment.findMany({ where: { createdAt: { gte: start } }, take: 5, orderBy: { createdAt: "desc" } }),
    prisma.supportTicket.count()
  ]);

  const totalSubscriptionRevenue = subscriptions.reduce((sum, sub) => sum + Math.max(0, toAmount(sub.plan?.monthlyPrice || 0) - toAmount(sub.manualDiscount || 0)), 0);
  const monthlySubscriptionRevenue = subscriptions
    .filter((sub) => new Date(sub.startsAt) >= start)
    .reduce((sum, sub) => sum + Math.max(0, toAmount(sub.plan?.monthlyPrice || 0) - toAmount(sub.manualDiscount || 0)), 0);

  const activePlansSummary = plans.map((plan) => ({
    id: plan.id,
    name: plan.name,
    monthlyPrice: Number(plan.monthlyPrice),
    yearlyPrice: Number(plan.yearlyPrice)
  }));
  const expiredSubscriptionsSummary = subscriptions.filter((sub) => sub.status === "EXPIRED").length;

  res.json({
    totalSalons,
    activeSalons,
    trialSalons,
    expiredSalons,
    suspendedSalons,
    demoLeadsCount,
    plansCount: plans.length,
    totalSubscriptionRevenue,
    monthlySubscriptionRevenue,
    supportTicketsCount,
    activePlansSummary,
    expiredSubscriptionsSummary,
    recentSalons,
    recentPayments,
    period
  });
}));

superAdminRouter.post("/salons", validate(schemas.salon), asyncHandler(async (req, res) => {
  const { ownerName, ownerEmail, ownerPassword, featureFlags, trialStartsAt, trialEndsAt, taxRate, ...salonData } = req.body;

  const salon = await prisma.$transaction(async (tx) => {
    const createdSalon = await tx.salon.create({
      data: {
        ...salonData,
        taxRate: taxRate != null ? toAmount(taxRate) : null,
        trialStartsAt: toDate(trialStartsAt),
        trialEndsAt: toDate(trialEndsAt),
        featureFlags: fullFeatureFlags(featureFlags)
      }
    });

    if (ownerEmail && ownerName && ownerPassword) {
      const owner = await tx.user.create({
        data: {
          name: ownerName,
          email: ownerEmail,
          passwordHash: await bcrypt.hash(ownerPassword, 10),
          systemRole: "SALON_USER"
        }
      });

      await tx.userSalon.create({
        data: {
          userId: owner.id,
          salonId: createdSalon.id,
          salonRole: "SALON_OWNER",
          permissions: defaultOwnerPermissions
        }
      });
    }

    return createdSalon;
  });

  res.status(201).json(salon);
}));

superAdminRouter.get("/salons", asyncHandler(async (req, res) => {
  const q = req.query.q ? String(req.query.q).trim() : "";
  const status = req.query.status ? String(req.query.status) : "";
  res.json(
    await prisma.salon.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(q ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { slug: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
            { phone: { contains: q, mode: "insensitive" } },
            { city: { contains: q, mode: "insensitive" } },
            { country: { contains: q, mode: "insensitive" } }
          ]
        } : {})
      },
      include: {
        subscriptions: { include: { plan: true, history: { orderBy: { createdAt: "desc" } } } },
        users: { include: { user: true } }
      },
      orderBy: { createdAt: "desc" }
    })
  );
}));
superAdminRouter.get("/salons/:id", asyncHandler(async (req, res) =>
  res.json(
    await prisma.salon.findUnique({
      where: { id: req.params.id },
      include: {
        subscriptions: { include: { plan: true, history: { orderBy: { createdAt: "desc" } } } },
        users: { include: { user: true, branch: true } },
        branches: true,
        services: true,
        customers: true
      }
    })
  )
));
superAdminRouter.patch("/salons/:id", validate(schemas.salon), asyncHandler(async (req, res) => {
  const { ownerName, ownerEmail, ownerPassword, trialStartsAt, trialEndsAt, taxRate, ...data } = req.body;
  res.json(await prisma.salon.update({
    where: { id: req.params.id },
    data: {
      ...data,
      taxRate: taxRate != null ? toAmount(taxRate) : null,
      trialStartsAt: trialStartsAt ? new Date(trialStartsAt) : null,
      trialEndsAt: trialEndsAt ? new Date(trialEndsAt) : null
    }
  }));
}));
superAdminRouter.patch("/salons/:id/archive", asyncHandler(async (req, res) => res.json(await prisma.salon.update({ where: { id: req.params.id }, data: { status: "EXPIRED" } }))));
superAdminRouter.patch("/salons/:id/status", asyncHandler(async (req, res) => res.json(await prisma.salon.update({ where: { id: req.params.id }, data: { status: req.body.status } }))));
superAdminRouter.patch("/salons/:id/features", asyncHandler(async (req, res) => res.json(await prisma.salon.update({ where: { id: req.params.id }, data: { featureFlags: fullFeatureFlags(req.body.featureFlags) } }))));
superAdminRouter.post("/salons/:id/impersonate", asyncHandler(async (req, res) => {
  const salon = await prisma.salon.findUnique({ where: { id: req.params.id } });
  if (!salon) return res.status(404).json({ message: "Salon not found" });
  await createAuditLog({
    actorUserId: req.user.userId,
    module: "SUPPORT",
    action: "OWNER_IMPERSONATION_REQUESTED",
    entityType: "SALON",
    entityId: salon.id,
    reference: salon.slug || salon.id,
    summary: `Support impersonation requested for ${salon.name}`,
    metadata: {
      actorUserId: req.user.userId,
      actorName: req.user.name,
      placeholder: true
    }
  });
  res.json({ message: "Owner impersonation placeholder ready for support workflow.", salonId: salon.id });
}));

superAdminRouter.post("/plans", validate(schemas.plan), asyncHandler(async (req, res) => {
  const {
    name,
    monthlyPrice,
    yearlyPrice,
    trialDays,
    branchLimit,
    userLimit,
    customerLimit,
    invoiceLimit,
    storageLimit,
    isCustom,
    featureFlags
  } = req.body;

  const plan = await prisma.plan.create({
    data: {
      name,
      trialDays,
      branchLimit,
      userLimit,
      customerLimit,
      invoiceLimit,
      featureFlags,
      monthlyPrice: toAmount(monthlyPrice),
      yearlyPrice: toAmount(yearlyPrice),
      storageLimit: storageLimit != null ? Number(storageLimit) : null,
      isCustom: Boolean(isCustom)
    }
  });
  res.status(201).json(plan);
}));
superAdminRouter.get("/plans", asyncHandler(async (req, res) => res.json(await prisma.plan.findMany({ orderBy: { createdAt: "desc" } }))));
superAdminRouter.patch("/plans/:id", validate(schemas.plan), asyncHandler(async (req, res) => {
  const {
    name,
    monthlyPrice,
    yearlyPrice,
    trialDays,
    branchLimit,
    userLimit,
    customerLimit,
    invoiceLimit,
    storageLimit,
    isCustom,
    featureFlags
  } = req.body;

  res.json(await prisma.plan.update({
    where: { id: req.params.id },
    data: {
      name,
      trialDays,
      branchLimit,
      userLimit,
      customerLimit,
      invoiceLimit,
      featureFlags,
      monthlyPrice: toAmount(monthlyPrice),
      yearlyPrice: toAmount(yearlyPrice),
      storageLimit: storageLimit != null ? Number(storageLimit) : null,
      isCustom: Boolean(isCustom)
    }
  }));
}));

superAdminRouter.post("/subscriptions", validate(schemas.subscription), asyncHandler(async (req, res) => {
  const sub = await prisma.$transaction(async (tx) => {
    const created = await tx.subscription.create({
      data: {
        ...req.body,
        manualDiscount: req.body.manualDiscount != null ? toAmount(req.body.manualDiscount) : null,
        startsAt: new Date(req.body.startsAt),
        endsAt: new Date(req.body.endsAt)
      }
    });
    await tx.subscriptionHistory.create({
      data: {
        subscriptionId: created.id,
        action: "CREATED",
        createdBy: req.user.name,
        toStatus: created.status,
        toPaymentStatus: created.paymentStatus || "PENDING",
        notes: created.notes || null
      }
    });
    return tx.subscription.findUnique({
      where: { id: created.id },
      include: { salon: true, plan: true, history: { orderBy: { createdAt: "desc" } } }
    });
  });
  res.status(201).json(sub);
}));
superAdminRouter.get("/subscriptions", asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  const paymentStatus = req.query.paymentStatus ? String(req.query.paymentStatus) : "";
  const q = req.query.q ? String(req.query.q).trim() : "";
  res.json(await prisma.subscription.findMany({
    where: {
      ...(status ? { status } : {}),
      ...(paymentStatus ? { paymentStatus } : {}),
      ...(q ? {
        OR: [
          { salon: { is: { name: { contains: q, mode: "insensitive" } } } },
          { plan: { is: { name: { contains: q, mode: "insensitive" } } } },
          { notes: { contains: q, mode: "insensitive" } }
        ]
      } : {})
    },
    include: { salon: true, plan: true, history: { orderBy: { createdAt: "desc" } } },
    orderBy: { startsAt: "desc" }
  }));
}));
superAdminRouter.patch("/subscriptions/:id", asyncHandler(async (req, res) => {
  const existing = await prisma.subscription.findUnique({
    where: { id: req.params.id },
    include: { plan: true }
  });
  if (!existing) return res.status(404).json({ message: "Subscription not found" });

  const nextPlan = req.body.planId && req.body.planId !== existing.planId
    ? await prisma.plan.findUnique({ where: { id: req.body.planId } })
    : existing.plan;

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.subscription.update({
      where: { id: req.params.id },
      data: {
        ...(req.body.status ? { status: req.body.status } : {}),
        ...(req.body.paymentStatus ? { paymentStatus: req.body.paymentStatus } : {}),
        ...(req.body.notes !== undefined ? { notes: req.body.notes } : {}),
        ...(req.body.manualDiscount !== undefined ? { manualDiscount: toAmount(req.body.manualDiscount) } : {}),
        ...(req.body.planId ? { planId: req.body.planId } : {}),
        ...(req.body.endsAt ? { endsAt: new Date(req.body.endsAt) } : {})
      }
    });

    const planChanged = req.body.planId && req.body.planId !== existing.planId;
    const oldMonthly = toAmount(existing.plan?.monthlyPrice || 0);
    const nextMonthly = toAmount(nextPlan?.monthlyPrice || 0);
    const action = planChanged
      ? nextMonthly > oldMonthly
        ? "UPGRADED"
        : nextMonthly < oldMonthly
          ? "DOWNGRADED"
          : "PLAN_CHANGED"
      : "UPDATED";

    await tx.subscriptionHistory.create({
      data: {
        subscriptionId: row.id,
        action,
        createdBy: req.user.name,
        fromStatus: existing.status,
        toStatus: row.status,
        fromPaymentStatus: existing.paymentStatus || "PENDING",
        toPaymentStatus: row.paymentStatus || "PENDING",
        notes: req.body.notes ?? row.notes ?? null
      }
    });

    return tx.subscription.findUnique({
      where: { id: row.id },
      include: { salon: true, plan: true, history: { orderBy: { createdAt: "desc" } } }
    });
  });

  res.json(updated);
}));
superAdminRouter.post("/subscriptions/:id/send-trial-reminder", asyncHandler(async (req, res) => {
  const result = await sendTrialReminder({
    subscriptionId: req.params.id,
    actorName: req.user.name
  });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(result);
}));
superAdminRouter.post("/subscriptions/:id/convert-demo", validate(schemas.convertSubscription), asyncHandler(async (req, res) => {
  const result = await convertDemoToPaid({
    subscriptionId: req.params.id,
    actorName: req.user.name,
    planId: req.body.planId,
    endsAt: req.body.endsAt,
    paymentStatus: req.body.paymentStatus,
    manualDiscount: req.body.manualDiscount,
    notes: req.body.notes
  });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(result);
}));
superAdminRouter.post("/subscriptions/run-demo-cleanup", asyncHandler(async (req, res) => {
  const result = await runExpiredDemoCleanup({
    actorName: req.user.name
  });
  return res.json(result);
}));

superAdminRouter.get("/demo-leads", asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  const q = req.query.q ? String(req.query.q).trim() : "";
  res.json(
    await prisma.demoLead.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(q ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
            { phone: { contains: q, mode: "insensitive" } },
            { message: { contains: q, mode: "insensitive" } }
          ]
        } : {})
      },
      include: {
        salon: {
          select: {
            id: true,
            name: true,
            slug: true,
            status: true
          }
        }
      },
      orderBy: { createdAt: "desc" }
    })
  );
}));
superAdminRouter.post("/demo-leads/:id/approve", validate(schemas.demoLeadReview), asyncHandler(async (req, res) => {
  const result = await approveDemoLead({
    leadId: req.params.id,
    actorName: req.user.name,
    planId: req.body.planId,
    trialDays: req.body.trialDays || 7,
    salonName: req.body.salonName,
    businessType: req.body.businessType,
    reviewNote: req.body.reviewNote
  });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.status(201).json(result);
}));
superAdminRouter.post("/demo-leads/:id/reject", validate(schemas.demoLeadReject), asyncHandler(async (req, res) => {
  const lead = await prisma.demoLead.findUnique({ where: { id: req.params.id } });
  if (!lead) return res.status(404).json({ message: "Demo lead not found" });
  if (lead.status === "APPROVED") {
    return res.status(400).json({ message: "Approved demo leads cannot be rejected directly." });
  }
  const updated = await prisma.demoLead.update({
    where: { id: req.params.id },
    data: {
      status: "REJECTED",
      reviewedAt: new Date(),
      reviewedByName: req.user.name,
      reviewNote: req.body.reviewNote
    }
  });
  return res.json(updated);
}));
superAdminRouter.post("/demo-leads/:id/resend-invite", asyncHandler(async (req, res) => {
  const result = await resendDemoInvite({ leadId: req.params.id });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(result);
}));
superAdminRouter.get("/support-tickets", asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  const priority = req.query.priority ? String(req.query.priority) : "";
  const q = req.query.q ? String(req.query.q).trim() : "";
  res.json(await prisma.supportTicket.findMany({
    where: {
      ...(status ? { status } : {}),
      ...(priority ? { priority } : {}),
      ...(q ? {
        OR: [
          { title: { contains: q, mode: "insensitive" } },
          { description: { contains: q, mode: "insensitive" } },
          { category: { contains: q, mode: "insensitive" } },
          { salon: { is: { name: { contains: q, mode: "insensitive" } } } }
        ]
      } : {})
    },
    include: { salon: true, messages: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } },
    orderBy: { createdAt: "desc" }
  }));
}));
superAdminRouter.patch("/support-tickets/:id", asyncHandler(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) return res.status(404).json({ message: "Support ticket not found" });

  if (ticket.status === "CLOSED") {
    const requestedStatus = req.body.status;
    if (!requestedStatus || !["OPEN", "PENDING"].includes(requestedStatus)) {
      return res.status(400).json({ message: "Closed tickets are read-only unless reopened first" });
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.supportTicket.update({ where: { id: req.params.id }, data: req.body });
    const eventMessages = [];
    if (req.body.status && req.body.status !== ticket.status) {
      eventMessages.push({
        ticketId: row.id,
        eventType: "STATUS_CHANGED",
        actorName: req.user.name,
        details: `Ticket moved from ${ticket.status} to ${req.body.status}`,
        fromStatus: ticket.status,
        toStatus: req.body.status
      });
    }
    if (req.body.assignedAgentName !== undefined && req.body.assignedAgentName !== ticket.assignedAgentName) {
      eventMessages.push({
        ticketId: row.id,
        eventType: "AGENT_ASSIGNED",
        actorName: req.user.name,
        details: req.body.assignedAgentName ? `Assigned to ${req.body.assignedAgentName}` : "Agent assignment cleared"
      });
    }
    if (req.body.internalNote !== undefined && req.body.internalNote !== ticket.internalNote) {
      eventMessages.push({
        ticketId: row.id,
        eventType: "NOTE_UPDATED",
        actorName: req.user.name,
        details: "Internal support note updated"
      });
    }
    if (eventMessages.length) {
      await tx.supportTicketEvent.createMany({ data: eventMessages });
    }
    return tx.supportTicket.findUnique({
      where: { id: row.id },
      include: { salon: true, messages: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } }
    });
  });
  res.json(updated);
}));
superAdminRouter.post("/support-tickets/:id/messages", asyncHandler(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) return res.status(404).json({ message: "Support ticket not found" });
  await prisma.$transaction(async (tx) => {
    await tx.supportTicketMessage.create({
      data: {
        ticketId: ticket.id,
        authorType: "SUPER_ADMIN",
        authorName: req.user.name,
        message: req.body.message,
        attachmentUrl: req.body.attachmentUrl || null
      }
    });
    await tx.supportTicket.update({ where: { id: ticket.id }, data: { status: req.body.status || "PENDING" } });
    await tx.supportTicketEvent.create({
      data: {
        ticketId: ticket.id,
        eventType: "REPLY_SENT",
        actorName: req.user.name,
        details: req.body.attachmentUrl ? "Support reply sent with attachment placeholder" : "Support reply sent",
        fromStatus: ticket.status,
        toStatus: req.body.status || "PENDING"
      }
    });
  });
  res.json(await prisma.supportTicket.findUnique({ where: { id: ticket.id }, include: { salon: true, messages: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } } }));
}));
superAdminRouter.get("/settings", asyncHandler(async (req, res) => {
  const settings = await prisma.globalSetting.findFirst();
  res.json(settings || { maintenanceMode: false, invoicePrefix: "INV", systemName: "Skillify Clone SaaS" });
}));
superAdminRouter.post("/settings", asyncHandler(async (req, res) => {
  const {
    systemName,
    globalLogo,
    maintenanceMode,
    taxLabel,
    defaultCurrency,
    defaultCountry,
    defaultCity,
    defaultTimezone,
    currencyOptions,
    notificationDefaults,
    whatsappNumber,
    smsProviderName,
    emailProviderName,
    whatsappProviderName,
    contactEmail,
    supportEmail,
    notificationEmail,
    termsUrl,
    termsContent,
    privacyUrl,
    privacyContent,
    demoBookingUrl,
    blogTitle,
    blogIntro,
    backupPolicyNote,
    invoicePrefix
  } = req.body;
  const data = {
    systemName,
    globalLogo: globalLogo || null,
    maintenanceMode: Boolean(maintenanceMode),
    taxLabel,
    defaultCurrency,
    defaultCountry: defaultCountry || null,
    defaultCity: defaultCity || null,
    defaultTimezone: defaultTimezone || null,
    currencyOptions: currencyOptions || [],
    notificationDefaults: notificationDefaults || {},
    whatsappNumber: whatsappNumber || null,
    smsProviderName: smsProviderName || null,
    emailProviderName: emailProviderName || null,
    whatsappProviderName: whatsappProviderName || null,
    contactEmail: contactEmail || null,
    supportEmail: supportEmail || null,
    notificationEmail: notificationEmail || null,
    termsUrl: termsUrl || null,
    termsContent: termsContent || null,
    privacyUrl: privacyUrl || null,
    privacyContent: privacyContent || null,
    demoBookingUrl: demoBookingUrl || null,
    blogTitle: blogTitle || null,
    blogIntro: blogIntro || null,
    backupPolicyNote: backupPolicyNote || null,
    invoicePrefix
  };
  const existing = await prisma.globalSetting.findFirst();
  if (!existing) {
    const created = await prisma.globalSetting.create({ data });
    return res.status(201).json(created);
  }
  const updated = await prisma.globalSetting.update({ where: { id: existing.id }, data });
  return res.json(updated);
}));
superAdminRouter.get("/audit-logs", asyncHandler(async (req, res) => {
  const q = req.query.q ? String(req.query.q).trim().toLowerCase() : "";
  const type = req.query.type ? String(req.query.type).trim() : "";
  const [salons, subscriptions, payments, tickets, leads] = await Promise.all([
    prisma.salon.findMany({ take: 10, orderBy: { createdAt: "desc" } }),
    prisma.subscription.findMany({ take: 10, orderBy: { startsAt: "desc" }, include: { salon: true, plan: true } }),
    prisma.payment.findMany({ take: 10, orderBy: { createdAt: "desc" }, include: { invoice: true } }),
    prisma.supportTicket.findMany({ take: 10, orderBy: { updatedAt: "desc" }, include: { salon: true } }),
    prisma.demoLead.findMany({ take: 10, orderBy: { createdAt: "desc" } })
  ]);

  const logs = [
    ...salons.map((salon) => ({
      id: `salon-${salon.id}`,
      type: "SALON_CREATED",
      action: `Salon ${salon.name} created`,
      meta: { salonId: salon.id, status: salon.status },
      createdAt: salon.createdAt
    })),
    ...subscriptions.map((subscription) => ({
      id: `subscription-${subscription.id}`,
      type: "SUBSCRIPTION_UPDATED",
      action: `${subscription.salon?.name || "Salon"} assigned ${subscription.plan?.name || "plan"} (${subscription.status})`,
      meta: { subscriptionId: subscription.id, status: subscription.status, paymentStatus: subscription.paymentStatus },
      createdAt: subscription.startsAt
    })),
    ...payments.map((payment) => ({
      id: `payment-${payment.id}`,
      type: "PAYMENT_RECORDED",
      action: `Payment ${payment.mode} recorded for invoice ${payment.invoice?.invoiceNumber || "-"}`,
      meta: { paymentId: payment.id, invoiceId: payment.invoiceId, amount: Number(payment.amount) },
      createdAt: payment.createdAt
    })),
    ...tickets.map((ticket) => ({
      id: `ticket-${ticket.id}`,
      type: "SUPPORT_ACTIVITY",
      action: `Support ticket ${ticket.title} is ${ticket.status}`,
      meta: { ticketId: ticket.id, salon: ticket.salon?.name || "Global" },
      createdAt: ticket.updatedAt
    })),
    ...leads.map((lead) => ({
      id: `lead-${lead.id}`,
      type: "DEMO_LEAD",
      action: `Demo request from ${lead.name}`,
      meta: { leadId: lead.id, email: lead.email },
      createdAt: lead.createdAt
    }))
  ]
    .filter((row) => {
      if (type && row.type !== type) return false;
      if (!q) return true;
      const haystack = `${row.type} ${row.action} ${JSON.stringify(row.meta || {})}`.toLowerCase();
      return haystack.includes(q);
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 30);

  res.json(logs);
}));

// ==================== SUPER ADMIN FRANCHISE STORES & GLOBAL MINI WEB ====================

const franchiseSlugify = (value) =>
  String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const generateTempPassword = () => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789@#";
  let out = "Stx@";
  for (let i = 0; i < 8; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
};

async function resolveFranchiseSalon(req) {
  const salonId = req.query.salonId || req.body?.salonId;
  const slug = req.query.slug || req.body?.slug;
  if (salonId) {
    const found = await prisma.salon.findUnique({ where: { id: String(salonId) } });
    if (found) return found;
  }
  if (slug) {
    const found = await prisma.salon.findUnique({ where: { slug: String(slug) } });
    if (found) return found;
  }
  const byDefaultSlug = await prisma.salon.findUnique({ where: { slug: "skillify" } });
  if (byDefaultSlug) return byDefaultSlug;
  return prisma.salon.findFirst({ orderBy: { createdAt: "asc" } });
}

superAdminRouter.get("/franchise/mini-web", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const [salons, setting, branches, categories, services] = await Promise.all([
    prisma.salon.findMany({
      select: { id: true, name: true, slug: true, city: true, status: true },
      orderBy: { createdAt: "asc" }
    }),
    prisma.salonSetting.findFirst({ where: { salonId: salon.id, branchId: null } }),
    prisma.branch.findMany({
      where: { salonId: salon.id },
      include: {
        users: {
          where: { isArchived: false },
          include: { user: { select: { id: true, name: true, email: true, isActive: true } } },
          orderBy: { id: "asc" }
        }
      },
      orderBy: { createdAt: "asc" }
    }),
    prisma.serviceCategory.findMany({ where: { salonId: salon.id }, orderBy: { name: "asc" } }),
    prisma.service.findMany({
      where: { salonId: salon.id, isActive: true },
      include: { category: true },
      orderBy: { name: "asc" }
    })
  ]);

  const adv = setting?.advancedSettings && typeof setting.advancedSettings === "object" ? setting.advancedSettings : {};
  const miniWeb = adv.miniWeb && typeof adv.miniWeb === "object" ? adv.miniWeb : {};
  const hqTeam = adv.hqTeam && typeof adv.hqTeam === "object" ? adv.hqTeam : {};
  const currentHqMeta = req.user?.id ? (hqTeam[req.user.id] || null) : null;
  const branchDetails = miniWeb.branchDetails && typeof miniWeb.branchDetails === "object" ? miniWeb.branchDetails : {};

  const enrichedBranches = branches.map((b) => {
    const manager =
      b.users.find((m) => m.salonRole === "BRANCH_MANAGER" || m.salonRole === "SALON_OWNER") ||
      b.users[0] ||
      null;
    const detail = branchDetails[b.id] || {};
    return {
      id: b.id,
      salonId: b.salonId,
      name: b.name,
      phone: b.phone || "",
      email: b.email || "",
      address: b.address || "",
      businessHours: b.businessHours || detail.hours || "9:30 AM – 9:30 PM",
      weeklyOff: b.weeklyOff || "",
      latitude: b.latitude != null ? Number(b.latitude) : (detail.latitude != null ? Number(detail.latitude) : null),
      longitude: b.longitude != null ? Number(b.longitude) : (detail.longitude != null ? Number(detail.longitude) : null),
      isActive: b.isActive,
      createdAt: b.createdAt,
      detail,
      owner: manager
        ? {
            membershipId: manager.id,
            userId: manager.user?.id || null,
            name: manager.user?.name || "",
            email: manager.user?.email || "",
            phone: manager.phone || "",
            role: manager.salonRole,
            isActive: manager.user?.isActive !== false
          }
        : null
    };
  });

  res.json({
    salon: {
      id: salon.id,
      name: salon.name,
      slug: salon.slug,
      phone: salon.phone || "",
      email: salon.email || "",
      address: salon.address || "",
      city: salon.city || ""
    },
    salons,
    branches: enrichedBranches,
    categories,
    services,
    miniWeb,
    currentHqMember: currentHqMeta
  });
}));

superAdminRouter.put("/franchise/mini-web", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const payload = req.body && typeof req.body === "object" ? req.body : {};
  const existing = await prisma.salonSetting.findFirst({
    where: { salonId: salon.id, branchId: null }
  });
  const prevAdv = existing?.advancedSettings && typeof existing.advancedSettings === "object" ? existing.advancedSettings : {};
  const prevGen = prevAdv.genericSettings && typeof prevAdv.genericSettings === "object" ? prevAdv.genericSettings : {};

  const nextAdv = {
    ...prevAdv,
    miniWeb: payload,
    genericSettings: {
      ...prevGen,
      miniWeb: payload
    }
  };

  if (existing) {
    await prisma.salonSetting.update({
      where: { id: existing.id },
      data: { advancedSettings: nextAdv }
    });
  } else {
    await prisma.salonSetting.create({
      data: {
        salonId: salon.id,
        branchId: null,
        advancedSettings: nextAdv
      }
    });
  }

  res.json({ ok: true, salonSlug: salon.slug, miniWeb: payload });
}));

superAdminRouter.post("/franchise/stores", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const {
    name,
    slug,
    phone,
    whatsappNumber,
    email,
    address,
    locality,
    city,
    state,
    country,
    pincode,
    businessHours,
    weeklyOff,
    latitude,
    longitude,
    mapUrl,
    coverImage,
    facilities,
    description,
    ownerName,
    ownerEmail,
    ownerPhone,
    ownerPassword
  } = req.body || {};

  if (!name || !String(name).trim()) {
    return res.status(400).json({ message: "Store name is required" });
  }
  if (!ownerName || !String(ownerName).trim() || !ownerEmail || !String(ownerEmail).trim()) {
    return res.status(400).json({ message: "Franchise owner name and email are required" });
  }

  const cleanOwnerEmail = String(ownerEmail).trim().toLowerCase();
  const plainPassword = String(ownerPassword || "").trim() || generateTempPassword();
  const passwordHash = await bcrypt.hash(plainPassword, 10);
  const parsedLat = latitude !== "" && latitude != null && !Number.isNaN(Number(latitude)) ? Number(latitude) : null;
  const parsedLng = longitude !== "" && longitude != null && !Number.isNaN(Number(longitude)) ? Number(longitude) : null;
  const cleanSlug = franchiseSlugify(slug || name);
  const cleanHours = String(businessHours || "9:30 AM – 9:30 PM").trim();

  const result = await prisma.$transaction(async (tx) => {
    const branch = await tx.branch.create({
      data: {
        salonId: salon.id,
        name: String(name).trim(),
        phone: String(phone || whatsappNumber || "").trim() || null,
        email: String(email || cleanOwnerEmail).trim() || null,
        address: String(address || "").trim() || null,
        businessHours: cleanHours,
        weeklyOff: String(weeklyOff || "").trim() || null,
        latitude: parsedLat,
        longitude: parsedLng,
        isActive: true
      }
    });

    let user = await tx.user.findUnique({ where: { email: cleanOwnerEmail } });
    if (user) {
      user = await tx.user.update({
        where: { id: user.id },
        data: {
          name: String(ownerName).trim(),
          passwordHash,
          isActive: true,
          passwordSetupRequired: false
        }
      });
    } else {
      user = await tx.user.create({
        data: {
          name: String(ownerName).trim(),
          email: cleanOwnerEmail,
          passwordHash,
          systemRole: "SALON_STAFF",
          isActive: true,
          passwordSetupRequired: false
        }
      });
    }

    const membership = await tx.userSalon.upsert({
      where: { userId_salonId: { userId: user.id, salonId: salon.id } },
      update: {
        salonRole: "BRANCH_MANAGER",
        branchId: branch.id,
        phone: String(ownerPhone || whatsappNumber || phone || "").trim() || null,
        roleTitle: "Franchise Owner",
        isArchived: false,
        permissions: defaultOwnerPermissions
      },
      create: {
        userId: user.id,
        salonId: salon.id,
        salonRole: "BRANCH_MANAGER",
        branchId: branch.id,
        phone: String(ownerPhone || whatsappNumber || phone || "").trim() || null,
        roleTitle: "Franchise Owner",
        permissions: defaultOwnerPermissions
      }
    });

    const setting = await tx.salonSetting.findFirst({ where: { salonId: salon.id, branchId: null } });
    const prevAdv = setting?.advancedSettings && typeof setting.advancedSettings === "object" ? setting.advancedSettings : {};
    const prevMiniWeb = prevAdv.miniWeb && typeof prevAdv.miniWeb === "object" ? prevAdv.miniWeb : {};
    const prevBranchDetails = prevMiniWeb.branchDetails && typeof prevMiniWeb.branchDetails === "object" ? prevMiniWeb.branchDetails : {};

    const detailRecord = {
      slug: cleanSlug,
      locality: String(locality || city || name).trim(),
      city: String(city || "").trim(),
      state: String(state || "").trim(),
      country: String(country || "India").trim(),
      pincode: String(pincode || "").trim(),
      phone: String(phone || "").trim(),
      whatsappNumber: String(whatsappNumber || phone || "").trim(),
      email: String(email || cleanOwnerEmail).trim(),
      hours: cleanHours,
      weeklyOff: String(weeklyOff || "").trim(),
      latitude: parsedLat,
      longitude: parsedLng,
      mapUrl: String(mapUrl || "").trim(),
      coverImage: String(coverImage || "").trim(),
      description: String(description || "").trim(),
      facilities: Array.isArray(facilities)
        ? facilities
        : String(facilities || "")
            .split(",")
            .map((f) => f.trim())
            .filter(Boolean)
    };

    const nextMiniWeb = {
      ...prevMiniWeb,
      branchDetails: {
        ...prevBranchDetails,
        [branch.id]: detailRecord
      }
    };

    const nextAdv = {
      ...prevAdv,
      miniWeb: nextMiniWeb,
      genericSettings: {
        ...(prevAdv.genericSettings && typeof prevAdv.genericSettings === "object" ? prevAdv.genericSettings : {}),
        miniWeb: nextMiniWeb
      }
    };

    if (setting) {
      await tx.salonSetting.update({ where: { id: setting.id }, data: { advancedSettings: nextAdv } });
    } else {
      await tx.salonSetting.create({ data: { salonId: salon.id, branchId: null, advancedSettings: nextAdv } });
    }

    return { branch, user, membership, detailRecord };
  });

  const loginUrl = process.env.FRANCHISE_PANEL_URL || "http://localhost:5173/login";
  res.status(201).json({
    branch: result.branch,
    detail: result.detailRecord,
    credentials: {
      ownerName: result.user.name,
      email: result.user.email,
      password: plainPassword,
      branchId: result.branch.id,
      branchName: result.branch.name,
      loginUrl
    }
  });
}));

superAdminRouter.patch("/franchise/stores/:branchId", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const existingBranch = await prisma.branch.findFirst({
    where: { id: req.params.branchId, salonId: salon.id }
  });
  if (!existingBranch) return res.status(404).json({ message: "Store not found" });

  const {
    name,
    slug,
    phone,
    whatsappNumber,
    email,
    address,
    locality,
    city,
    state,
    country,
    pincode,
    businessHours,
    weeklyOff,
    latitude,
    longitude,
    mapUrl,
    coverImage,
    facilities,
    description,
    isActive
  } = req.body || {};

  const parsedLat = latitude !== "" && latitude != null && !Number.isNaN(Number(latitude)) ? Number(latitude) : existingBranch.latitude;
  const parsedLng = longitude !== "" && longitude != null && !Number.isNaN(Number(longitude)) ? Number(longitude) : existingBranch.longitude;

  const updatedBranch = await prisma.branch.update({
    where: { id: existingBranch.id },
    data: {
      ...(name !== undefined ? { name: String(name).trim() } : {}),
      ...(phone !== undefined ? { phone: String(phone).trim() || null } : {}),
      ...(email !== undefined ? { email: String(email).trim() || null } : {}),
      ...(address !== undefined ? { address: String(address).trim() || null } : {}),
      ...(businessHours !== undefined ? { businessHours: String(businessHours).trim() || null } : {}),
      ...(weeklyOff !== undefined ? { weeklyOff: String(weeklyOff).trim() || null } : {}),
      ...(latitude !== undefined ? { latitude: parsedLat } : {}),
      ...(longitude !== undefined ? { longitude: parsedLng } : {}),
      ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {})
    }
  });

  const setting = await prisma.salonSetting.findFirst({ where: { salonId: salon.id, branchId: null } });
  const prevAdv = setting?.advancedSettings && typeof setting.advancedSettings === "object" ? setting.advancedSettings : {};
  const prevMiniWeb = prevAdv.miniWeb && typeof prevAdv.miniWeb === "object" ? prevAdv.miniWeb : {};
  const prevBranchDetails = prevMiniWeb.branchDetails && typeof prevMiniWeb.branchDetails === "object" ? prevMiniWeb.branchDetails : {};
  const prevDetail = prevBranchDetails[existingBranch.id] || {};

  const nextDetail = {
    ...prevDetail,
    ...(slug !== undefined ? { slug: franchiseSlugify(slug || updatedBranch.name) } : {}),
    ...(locality !== undefined ? { locality: String(locality).trim() } : {}),
    ...(city !== undefined ? { city: String(city).trim() } : {}),
    ...(state !== undefined ? { state: String(state).trim() } : {}),
    ...(country !== undefined ? { country: String(country).trim() } : {}),
    ...(pincode !== undefined ? { pincode: String(pincode).trim() } : {}),
    ...(phone !== undefined ? { phone: String(phone).trim() } : {}),
    ...(whatsappNumber !== undefined ? { whatsappNumber: String(whatsappNumber).trim() } : {}),
    ...(email !== undefined ? { email: String(email).trim() } : {}),
    ...(businessHours !== undefined ? { hours: String(businessHours).trim() } : {}),
    ...(weeklyOff !== undefined ? { weeklyOff: String(weeklyOff).trim() } : {}),
    ...(latitude !== undefined ? { latitude: parsedLat != null ? Number(parsedLat) : null } : {}),
    ...(longitude !== undefined ? { longitude: parsedLng != null ? Number(parsedLng) : null } : {}),
    ...(mapUrl !== undefined ? { mapUrl: String(mapUrl).trim() } : {}),
    ...(coverImage !== undefined ? { coverImage: String(coverImage).trim() } : {}),
    ...(description !== undefined ? { description: String(description).trim() } : {}),
    ...(facilities !== undefined
      ? {
          facilities: Array.isArray(facilities)
            ? facilities
            : String(facilities || "")
                .split(",")
                .map((f) => f.trim())
                .filter(Boolean)
        }
      : {})
  };

  const nextMiniWeb = {
    ...prevMiniWeb,
    branchDetails: {
      ...prevBranchDetails,
      [existingBranch.id]: nextDetail
    }
  };

  const nextAdv = {
    ...prevAdv,
    miniWeb: nextMiniWeb,
    genericSettings: {
      ...(prevAdv.genericSettings && typeof prevAdv.genericSettings === "object" ? prevAdv.genericSettings : {}),
      miniWeb: nextMiniWeb
    }
  };

  if (setting) {
    await prisma.salonSetting.update({ where: { id: setting.id }, data: { advancedSettings: nextAdv } });
  } else {
    await prisma.salonSetting.create({ data: { salonId: salon.id, branchId: null, advancedSettings: nextAdv } });
  }

  res.json({ branch: updatedBranch, detail: nextDetail });
}));

superAdminRouter.post("/franchise/stores/:branchId/reset-credentials", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const branch = await prisma.branch.findFirst({
    where: { id: req.params.branchId, salonId: salon.id },
    include: {
      users: {
        where: { isArchived: false },
        include: { user: true },
        orderBy: { id: "asc" }
      }
    }
  });
  if (!branch) return res.status(404).json({ message: "Store not found" });

  const existingMgr =
    branch.users.find((m) => m.salonRole === "BRANCH_MANAGER" || m.salonRole === "SALON_OWNER") ||
    branch.users[0] ||
    null;

  const ownerName = String(req.body?.ownerName || existingMgr?.user?.name || `${branch.name} Manager`).trim();
  const ownerEmail = String(req.body?.ownerEmail || existingMgr?.user?.email || "").trim().toLowerCase();
  if (!ownerEmail) {
    return res.status(400).json({ message: "Please provide franchise owner email" });
  }

  const plainPassword = String(req.body?.ownerPassword || "").trim() || generateTempPassword();
  const passwordHash = await bcrypt.hash(plainPassword, 10);

  let user = await prisma.user.findUnique({ where: { email: ownerEmail } });
  if (user) {
    user = await prisma.user.update({
      where: { id: user.id },
      data: { name: ownerName, passwordHash, isActive: true, passwordSetupRequired: false }
    });
  } else {
    user = await prisma.user.create({
      data: {
        name: ownerName,
        email: ownerEmail,
        passwordHash,
        systemRole: "SALON_STAFF",
        isActive: true,
        passwordSetupRequired: false
      }
    });
  }

  await prisma.userSalon.upsert({
    where: { userId_salonId: { userId: user.id, salonId: salon.id } },
    update: {
      salonRole: "BRANCH_MANAGER",
      branchId: branch.id,
      isArchived: false,
      permissions: defaultOwnerPermissions
    },
    create: {
      userId: user.id,
      salonId: salon.id,
      salonRole: "BRANCH_MANAGER",
      branchId: branch.id,
      roleTitle: "Franchise Owner",
      permissions: defaultOwnerPermissions
    }
  });

  const loginUrl = process.env.FRANCHISE_PANEL_URL || "http://localhost:5173/login";
  res.json({
    credentials: {
      ownerName: user.name,
      email: user.email,
      password: plainPassword,
      branchId: branch.id,
      branchName: branch.name,
      loginUrl
    }
  });
}));

superAdminRouter.patch("/franchise/stores/:branchId/status", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const existing = await prisma.branch.findFirst({
    where: { id: req.params.branchId, salonId: salon.id }
  });
  if (!existing) return res.status(404).json({ message: "Store not found" });

  const updated = await prisma.branch.update({
    where: { id: existing.id },
    data: { isActive: Boolean(req.body?.isActive) }
  });
  res.json(updated);
}));

superAdminRouter.get("/franchise/enquiries", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.json([]);

  const enquiries = await prisma.enquiry.findMany({
    where: { salonId: salon.id },
    orderBy: { createdAt: "desc" },
    take: 200
  });
  res.json(enquiries);
}));

superAdminRouter.patch("/franchise/services/:serviceId", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const existing = await prisma.service.findFirst({
    where: { id: req.params.serviceId, salonId: salon.id }
  });
  if (!existing) return res.status(404).json({ message: "Service not found" });

  const updated = await prisma.service.update({
    where: { id: existing.id },
    data: {
      ...(req.body?.isPublicVisible !== undefined ? { isPublicVisible: Boolean(req.body.isPublicVisible) } : {}),
      ...(req.body?.price !== undefined ? { price: Number(req.body.price) } : {}),
      ...(req.body?.name !== undefined ? { name: String(req.body.name).trim() } : {})
    },
    include: { category: true }
  });
  res.json(updated);
}));

// ==================== SUPER ADMIN HQ TEAM & PERMISSIONS ====================

async function getHqTeamMeta(salonId) {
  const setting = await prisma.salonSetting.findFirst({ where: { salonId, branchId: null } });
  const adv = setting?.advancedSettings && typeof setting.advancedSettings === "object" ? setting.advancedSettings : {};
  const hqTeam = adv.hqTeam && typeof adv.hqTeam === "object" ? adv.hqTeam : {};
  return { setting, adv, hqTeam };
}

async function saveHqTeamMeta(salonId, setting, adv, nextHqTeam) {
  const nextAdv = { ...adv, hqTeam: nextHqTeam };
  if (setting) {
    await prisma.salonSetting.update({ where: { id: setting.id }, data: { advancedSettings: nextAdv } });
  } else {
    await prisma.salonSetting.create({ data: { salonId, branchId: null, advancedSettings: nextAdv } });
  }
}

superAdminRouter.get("/team", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  const { hqTeam } = salon ? await getHqTeamMeta(salon.id) : { hqTeam: {} };
  const users = await prisma.user.findMany({
    where: { systemRole: "SUPER_ADMIN" },
    select: { id: true, name: true, email: true, isActive: true, createdAt: true },
    orderBy: { createdAt: "asc" }
  });

  const members = users.map((u) => {
    const meta = hqTeam[u.id] || {};
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      status: u.isActive === false ? "inactive" : "active",
      role: meta.role || "SUPER_ADMIN",
      designation: meta.designation || "Super Administrator",
      department: meta.department || "Headquarters",
      phone: meta.phone || "",
      permissions: meta.permissions || null,
      createdAt: u.createdAt
    };
  });

  res.json(members);
}));

superAdminRouter.post("/team", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const { name, email, password, role, designation, department, phone, permissions, status } = req.body || {};
  if (!name || !String(name).trim() || !email || !String(email).trim() || !password || String(password).length < 6) {
    return res.status(400).json({ message: "Name, valid email, and password (min 6 chars) are required" });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const passwordHash = await bcrypt.hash(String(password), 10);

  const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
  const user = existing
    ? await prisma.user.update({
        where: { id: existing.id },
        data: {
          name: String(name).trim(),
          passwordHash,
          systemRole: "SUPER_ADMIN",
          isActive: status !== "inactive",
          passwordSetupRequired: false
        }
      })
    : await prisma.user.create({
        data: {
          name: String(name).trim(),
          email: cleanEmail,
          passwordHash,
          systemRole: "SUPER_ADMIN",
          isActive: status !== "inactive",
          passwordSetupRequired: false
        }
      });

  const { setting, adv, hqTeam } = await getHqTeamMeta(salon.id);
  const nextHqTeam = {
    ...hqTeam,
    [user.id]: {
      role: role || "STAFF",
      designation: String(designation || "HQ Team Member").trim(),
      department: String(department || "Operations").trim(),
      phone: String(phone || "").trim(),
      permissions: permissions || { overview: ["view"] }
    }
  };
  await saveHqTeamMeta(salon.id, setting, adv, nextHqTeam);

  res.status(201).json({
    id: user.id,
    name: user.name,
    email: user.email,
    status: user.isActive === false ? "inactive" : "active",
    ...nextHqTeam[user.id]
  });
}));

superAdminRouter.patch("/team/:userId", asyncHandler(async (req, res) => {
  const salon = await resolveFranchiseSalon(req);
  if (!salon) return res.status(404).json({ message: "No salon found" });

  const existing = await prisma.user.findUnique({ where: { id: req.params.userId } });
  if (!existing) return res.status(404).json({ message: "Team member not found" });

  const { name, password, role, designation, department, phone, permissions, status } = req.body || {};
  const userUpdate = {};
  if (name !== undefined && String(name).trim()) userUpdate.name = String(name).trim();
  if (password && String(password).trim().length >= 6) {
    userUpdate.passwordHash = await bcrypt.hash(String(password).trim(), 10);
  }
  if (status !== undefined) userUpdate.isActive = status !== "inactive";

  const updated = Object.keys(userUpdate).length
    ? await prisma.user.update({ where: { id: existing.id }, data: userUpdate })
    : existing;

  const { setting, adv, hqTeam } = await getHqTeamMeta(salon.id);
  const prevMeta = hqTeam[existing.id] || {};
  const nextMeta = {
    role: role !== undefined ? role : (prevMeta.role || "SUPER_ADMIN"),
    designation: designation !== undefined ? String(designation).trim() : (prevMeta.designation || "Super Administrator"),
    department: department !== undefined ? String(department).trim() : (prevMeta.department || "Headquarters"),
    phone: phone !== undefined ? String(phone).trim() : (prevMeta.phone || ""),
    permissions: permissions !== undefined ? permissions : (prevMeta.permissions || null)
  };
  await saveHqTeamMeta(salon.id, setting, adv, { ...hqTeam, [existing.id]: nextMeta });

  res.json({
    id: updated.id,
    name: updated.name,
    email: updated.email,
    status: updated.isActive === false ? "inactive" : "active",
    ...nextMeta
  });
}));

superAdminRouter.delete("/team/:userId", asyncHandler(async (req, res) => {
  if (req.user?.id === req.params.userId) {
    return res.status(400).json({ message: "You cannot deactivate your own active Super Admin account" });
  }
  const existing = await prisma.user.findUnique({ where: { id: req.params.userId } });
  if (!existing) return res.status(404).json({ message: "Team member not found" });

  await prisma.user.update({
    where: { id: existing.id },
    data: { isActive: false }
  });
  res.json({ ok: true, id: existing.id });
}));
