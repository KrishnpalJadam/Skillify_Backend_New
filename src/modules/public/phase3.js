import { prisma } from "../../lib/prisma.js";
import { createOnlineOrder, createPublicAppointment, ensurePublicStoreEnabled, getPublicCatalogData, resolvePublicSalonBySlug, trackCatalogEvent, validateCartAgainstStock } from "../../lib/phase3.js";
import { getNotificationToggles } from "../../lib/emailAutomation.js";
import { attemptCustomerTemplateEmail } from "../../lib/emailNotifications.js";
import { createStaffNotification } from "../../lib/phase4.js";
import { asyncHandler } from "../../lib/async-handler.js";
import { schemas, validate } from "../../middlewares/validate.js";

export const registerPublicPhase3Routes = (publicRouter) => {
  publicRouter.get("/salons/:slug/mini-web", asyncHandler(async (req, res) => {
    const salon = await prisma.salon.findUnique({
      where: { slug: req.params.slug },
      select: {
        id: true,
        name: true,
        slug: true,
        phone: true,
        email: true,
        address: true,
        city: true,
        country: true,
        currency: true,
        logoUrl: true,
        status: true
      }
    });
    if (!salon) return res.status(404).json({ message: "Salon not found" });

    const [setting, branches, categories, services, staff, catalogOffers] = await Promise.all([
      prisma.salonSetting.findFirst({ where: { salonId: salon.id, branchId: null } }),
      prisma.branch.findMany({ where: { salonId: salon.id, isActive: true }, orderBy: { createdAt: "asc" } }),
      prisma.serviceCategory.findMany({ where: { salonId: salon.id }, orderBy: { name: "asc" } }),
      prisma.service.findMany({
        where: { salonId: salon.id, isActive: true, isPublicVisible: true },
        include: { category: true, branch: true },
        orderBy: { name: "asc" }
      }),
      prisma.userSalon.findMany({
        where: { salonId: salon.id, isArchived: false, user: { isActive: true } },
        include: { user: { select: { id: true, name: true } }, branch: { select: { id: true, name: true } } },
        orderBy: { id: "asc" }
      }),
      prisma.catalogOffer.findMany({
        where: { salonId: salon.id, isActive: true },
        orderBy: { createdAt: "desc" }
      })
    ]);

    const advanced = setting?.advancedSettings && typeof setting.advancedSettings === "object" ? setting.advancedSettings : {};
    const miniWeb = advanced.miniWeb && typeof advanced.miniWeb === "object" ? advanced.miniWeb : {};

    res.json({
      salon,
      branches,
      categories,
      services,
      staff: staff.map((s) => ({
        id: s.id,
        name: s.user?.name || "Stylist",
        roleTitle: s.roleTitle || s.salonRole,
        branchId: s.branchId,
        branchName: s.branch?.name || null,
        avatarUrl: s.avatarUrl || null
      })),
      catalogOffers,
      miniWeb
    });
  }));

  publicRouter.post("/salons/:slug/franchise-enquiry", asyncHandler(async (req, res) => {
    const salon = await prisma.salon.findUnique({ where: { slug: req.params.slug }, select: { id: true } });
    if (!salon) return res.status(404).json({ message: "Salon not found" });
    const name = String(req.body.fullName || req.body.name || "").trim();
    const phone = String(req.body.mobile || req.body.phone || "").trim();
    const email = String(req.body.email || "").trim();
    if (!name || !phone) return res.status(400).json({ message: "Name and phone are required" });

    const noteParts = [
      req.body.city ? `City: ${req.body.city}` : "",
      req.body.state ? `State: ${req.body.state}` : "",
      req.body.budget ? `Budget: ${req.body.budget}` : "",
      req.body.hasSpace || req.body.space ? `Space: ${req.body.hasSpace || req.body.space}` : "",
      req.body.startDate ? `Start Timeline: ${req.body.startDate}` : "",
      req.body.franchiseSlug ? `Opportunity: ${req.body.franchiseSlug}` : "",
      req.body.notes ? `Notes: ${req.body.notes}` : ""
    ].filter(Boolean);

    const enquiry = await prisma.enquiry.create({
      data: {
        salonId: salon.id,
        name,
        phone,
        email: email || null,
        source: String(req.body.source || "STYLUXE_WEB_FRANCHISE"),
        serviceInterest: "Franchise Enquiry",
        notes: noteParts.join(" | ") || "Submitted from Styluxe Web",
        status: "NEW"
      }
    });
    res.status(201).json({ ok: true, id: enquiry.id, message: "Enquiry submitted successfully" });
  }));

  publicRouter.get("/salons/:slug", asyncHandler(async (req, res) => {
    res.json(await getPublicCatalogData(req.params.slug));
  }));
  publicRouter.get("/salons/:slug/services", asyncHandler(async (req, res) => {
    const data = await getPublicCatalogData(req.params.slug);
    res.json({ salon: data.salon, settings: data.settings, services: data.services });
  }));
  publicRouter.get("/salons/:slug/packages", asyncHandler(async (req, res) => {
    const data = await getPublicCatalogData(req.params.slug);
    res.json({ salon: data.salon, settings: data.settings, packages: data.packages });
  }));
  publicRouter.get("/salons/:slug/memberships", asyncHandler(async (req, res) => {
    const data = await getPublicCatalogData(req.params.slug);
    res.json({ salon: data.salon, settings: data.settings, memberships: data.memberships });
  }));
  publicRouter.get("/salons/:slug/products", asyncHandler(async (req, res) => {
    const data = await getPublicCatalogData(req.params.slug);
    res.json({ salon: data.salon, settings: data.settings, products: data.products });
  }));
  publicRouter.get("/salons/:slug/offers", asyncHandler(async (req, res) => {
    const data = await getPublicCatalogData(req.params.slug);
    res.json({ salon: data.salon, settings: data.settings, offers: data.offers });
  }));
  publicRouter.post("/salons/:slug/analytics/event", validate(schemas.catalogEvent), asyncHandler(async (req, res) => {
    const event = await trackCatalogEvent({ slug: req.params.slug, body: req.body });
    res.status(201).json({ ok: true, eventId: event?.id || null });
  }));
  publicRouter.post("/salons/:slug/book", validate(schemas.publicBooking), asyncHandler(async (req, res) => {
    const appointment = await createPublicAppointment({ slug: req.params.slug, body: req.body });
    const { isOn, emailEnabled } = await getNotificationToggles(appointment.salonId, appointment.branchId || null).catch(() => ({ isOn: () => true, emailEnabled: true }));
    if (isOn("messageForAppointments") && isOn("appointmentConfirmedToCustomer") && emailEnabled) {
      await attemptCustomerTemplateEmail({
        salonId: appointment.salonId,
        toEmail: appointment.customer?.email || "",
        templateType: "appointment_confirmation",
        context: {
          appointmentId: appointment.id,
          customerId: appointment.customerId
        }
      });
    }
    if (isOn("messageForAppointments") && isOn("onlineAppointmentBookedToOwner")) {
      await createStaffNotification({
        salonId: appointment.salonId,
        userSalonId: null,
        title: "New online appointment booked",
        message: `A customer booked an appointment for ${new Date(appointment.startAt).toLocaleString()}.`,
        type: "APPOINTMENT",
        linkUrl: `/admin/appointments/${appointment.id}`
      }).catch(() => {});
    }
    res.status(201).json(appointment);
  }));
  publicRouter.post("/salons/:slug/cart/validate", validate(schemas.cartValidate), asyncHandler(async (req, res) => {
    const { salon } = await resolvePublicSalonBySlug(req.params.slug);
    await ensurePublicStoreEnabled(salon.id);
    const products = await validateCartAgainstStock(salon.id, req.body.items);
    res.json({ ok: true, products });
  }));
  publicRouter.post("/salons/:slug/orders", validate(schemas.createOrder), asyncHandler(async (req, res) => {
    const { salon } = await resolvePublicSalonBySlug(req.params.slug);
    await ensurePublicStoreEnabled(salon.id);
    const order = await createOnlineOrder({ salonId: salon.id, body: req.body, source: "PUBLIC_STORE" });
    const { isOn, emailEnabled } = await getNotificationToggles(salon.id, order.branchId || null).catch(() => ({ isOn: () => true, emailEnabled: true }));
    if (isOn("messageForOrders") && isOn("orderConfirmed") && emailEnabled) {
      await attemptCustomerTemplateEmail({
        salonId: salon.id,
        toEmail: order.customer?.email || "",
        templateType: "order_confirmation",
        context: {
          orderId: order.id,
          customerId: order.customerId
        }
      });
    }
    if ((order.couponCode || order.giftCardCode) && isOn("onlineRedeemablePurchaseToOwner")) {
      await createStaffNotification({
        salonId: salon.id,
        userSalonId: null,
        title: "Online redeemable purchase",
        message: `Order ${order.orderNumber} used ${order.couponCode ? `coupon ${order.couponCode}` : `gift card ${order.giftCardCode}`}.`,
        type: "ORDER",
        linkUrl: `/admin/orders/${order.id}`
      }).catch(() => {});
    }
    res.status(201).json(order);
  }));
};
