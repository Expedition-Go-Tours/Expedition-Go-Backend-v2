# Stays dashboard API coverage

This is the contract between the Stays frontend
(`Expedition-Go-Tours/TravioGhana-Stays`) and this backend. It maps every live
call in the frontend's Stays API modules to the route that serves it.

Canonical base: `/api/v1/travioghana/supplier/stays` (the legacy
`/api/travioghana/supplier/stays` alias mounts the same router). The frontend
writes `/stays/supplier/...`; `src/lib/axios.ts` applies the Ghana rewrite.

Shared account endpoints are served by the platform API under
`/api/v1/travioghana/supplier/...`, `/api/v1/users/...`, `/api/v1/suppliers/...`
and `/api/v1/auth/...`.

## Workspace endpoints

| Frontend function (`src/features/stays/...`) | Method + path | Backend handler | State |
| --- | --- | --- | --- |
| `api.fetchStaysDashboard` | `GET /dashboard?period=&compare=` | `staysController.getDashboard` | Exists; returns `happeningToday`, `properties`, `performance`, `settings` |
| `api.listProperties` | `GET /properties` | `staysController.listProperties` | Exists |
| `api.getProperty` | `GET /properties/:id` | `staysController.getProperty` | Exists |
| `api.createProperty` | `POST /properties` | `staysController.createProperty` | Exists |
| `api.updateProperty` | `PATCH /properties/:id` | `staysController.updateProperty` | Exists |
| `api.deleteProperty` | `DELETE /properties/:id` | `staysController.deleteProperty` | Exists |
| `api.submitProperty` | `POST /properties/:id/submit-for-review` | `staysController.submitProperty` | Exists |
| `api.addPropertyPhotos` | `POST /properties/:id/photos` | `staysController.addPhotos` | Exists |
| `api.removePropertyPhoto` | `DELETE /properties/:id/photos/:index` | `staysController.removePhoto` | Exists |
| `api.saveRatePlan` | `POST /properties/:id/rate-plans` · `PATCH /properties/:id/rate-plans/:planId` | `staysController.saveRatePlan` | Exists |
| `api.deleteRatePlan` | `DELETE /properties/:id/rate-plans/:planId` | `staysController.deleteRatePlan` | Exists |
| `api.getAvailability` | `GET /properties/:id/availability` | `staysController.getAvailability` | Exists |
| `api.setAvailabilityCell` | `PUT /properties/:id/availability` | `staysController.setAvailabilityCell` | Exists |
| `api.clearAvailabilityCell` | `DELETE /properties/:id/availability` | `staysController.clearAvailabilityCell` | Exists |
| `api.setAvailabilityRange` | `POST /properties/:id/availability/bulk` | `staysAvailabilityController.bulkAvailability` | Exists |
| `api.copyAvailabilityRange` | `POST /properties/:id/availability/copy` | `staysAvailabilityController.copyAvailability` | Exists |
| `api.listStaysBookings` | `GET /bookings` | `staysBookingsController.listBookings` | Exists |
| `api.updateBookingStatus` | `PATCH /bookings/:id/status` | `staysBookingsController.updateBookingStatus` | Exists |
| `api.quoteStayBooking` | `POST /bookings/quote` | `staysBookingsController.quoteBooking` | Exists |
| `api.createStayBooking` | `POST /bookings` | `staysBookingsController.createBooking` | Exists |
| `api.listOffers` | `GET /offers` | `staysOffersController.listOffers` | Exists |
| `api.getOffer` | `GET /offers/:id` | `staysOffersController.getOffer` | Exists |
| `api.saveOffer` | `POST /offers` · `PATCH /offers/:id` | `staysOffersController.saveOffer` | Exists |
| `api.toggleOffer` | `POST /offers/:id/toggle` | `staysOffersController.toggleOffer` | Exists |
| `api.deleteOffer` | `DELETE /offers/:id` | `staysOffersController.deleteOffer` | Exists |
| `api.listStaysReviews` | `GET /reviews` | `staysAnalyticsController.listReviews` | Exists |
| `api.replyToStaysReview` | `POST /reviews/:id/reply` | `staysAnalyticsController.replyToReview` | Exists |
| `api.fetchCancellationSummary` | `GET /cancellation` | `staysBookingsController.getCancellationSummary` | Exists |
| `api.fetchCancellationRecords` | `GET /cancellation/records` | `staysBookingsController.getCancellationRecords` | Exists |
| `api.fetchStaysAnalytics` | `GET /analytics` | `staysAnalyticsController.getAnalytics` | Exists |
| `api.fetchStaysAnalyticsSummary` | `GET /analytics/summary` | `staysAnalyticsController.getAnalyticsSummary` | Exists |
| `api.fetchStaysPropertyAnalytics` | `GET /analytics/properties` | `staysAnalyticsController.getPropertyAnalytics` | Exists |
| `api.fetchStaysMonthlyRevenue` | `GET /analytics/monthly-revenue` | `staysAnalyticsController.getMonthlyRevenue` | Exists |
| `financeApi.fetchFinanceSummary` | `GET /finance/summary` | `staysFinanceController.getSummary` | Exists |
| `financeApi.fetchFinanceEarnings` | `GET /finance/earnings` | `staysFinanceController.getEarnings` | Exists |
| `financeApi.fetchPayoutRequests` | `GET /finance/payouts/requests` | `staysFinanceController.getPayoutRequests` | Exists |
| `financeApi.createPayoutRequest` | `POST /finance/payout/request` | `staysFinanceController.createPayoutRequest` | Exists |
| `financeApi.cancelPayoutRequest` | `PATCH /finance/payouts/requests/:id/cancel` | `staysFinanceController.cancelPayoutRequest` | Exists |
| `financeApi.fetchPayoutSettings` | `GET /finance/payout-settings` | `financeController.getPayoutSettings` | Exists |
| `financeApi.updatePayoutSettings` | `PATCH /finance/payout-settings` | `financeController.updatePayoutSettings` | Exists |
| `financeApi.getFinanceCharges` | `GET /finance/charges` | `staysFinanceController.getCharges` | Exists |
| `financeApi.fetchFinanceDisputes` | `GET /finance/disputes` | `staysFinanceController.getDisputes` | Exists |
| `financeApi.createRefundRequest` | `POST /disputes` | `staysFinanceController.createDispute` | Exists |
| `financeApi.withdrawRefundRequest` | `PATCH /disputes/:id/withdraw` | `staysFinanceController.withdrawDispute` | Exists |
| `financeApi.fetchPayoutMethods` | `GET /payout-methods/me` | `payoutMethodController.getMyMethods` | Exists |
| `financeApi.createPayoutMethod` | `POST /payout-methods` | `payoutMethodController.addMethod` | Exists |
| `financeApi.updatePayoutMethod` | `PATCH /payout-methods/:id` | `payoutMethodController.updateMethod` | Exists |
| `financeApi.deletePayoutMethod` | `DELETE /payout-methods/:id` | `payoutMethodController.deleteMethod` | Exists |
| `financeApi.fetchSupplierClaims` | `GET /refund-claims/supplier` | `staysFinanceController.getRefundClaims` | Exists |
| `financeApi.approveClaim` | `PATCH /refund-claims/supplier/:id/approve` | `staysFinanceController.approveRefundClaim` | Exists |
| `financeApi.declineClaim` | `PATCH /refund-claims/supplier/:id/decline` | `staysFinanceController.declineRefundClaim` | Exists |
| `customersApi.listStaysConversations` | `GET /conversations?domain=stays` | `chatController.getConversations` | Exists |
| `customersApi.listStaysConversationMessages` | `GET /conversations/:id/messages` | `chatController.getMessages` | Exists |
| `customersApi.sendStaysMessage` | `POST /conversations/:id/messages` | `chatController.sendMessage` | Exists |
| `customersApi.markStaysConversationRead` | `PATCH /conversations/:id/read` | `chatController.markAsRead` | Exists |
| `customersApi.deleteStaysConversation` | `DELETE /conversations/:id` | `chatController.deleteConversation` | Exists |
| `customersApi.uploadStaysChatImage` | `POST /chat/upload` | `chatController.uploadImage` | Exists; `/upload` alias retained |
| `notifications.api.fetchStaysNotifications` | `GET /notifications?domain=stays` | `notificationController.getNotifications` | Exists |
| `notifications.api.markStaysNotificationAsRead` | `PATCH /notifications/:id/read` | `notificationController.markAsRead` | Exists |
| `notifications.api.markAllStaysNotificationsAsRead` | `PATCH /notifications/mark-all-read` | `notificationController.markAllAsRead` | Exists |
| `notifications.api.deleteStaysNotification` | `DELETE /notifications/:id` | `notificationController.deleteNotification` | Exists |
| `notifications.api.deleteAllStaysNotifications` | `DELETE /notifications?domain=stays` | `notificationController.deleteAll` | Exists |
| `verification.api.loadStaysVerification` | `GET /verification` | `staysVerificationController.getVerification` | Exists |
| `verification.api.addStaysDocument` | `POST /verification/documents` | `staysVerificationController.addDocument` | Exists |
| `verification.api.replaceStaysDocument` | `POST /verification/documents/:id/replace` | `staysVerificationController.replaceDocument` | Exists |

## Shared account endpoints

These are account-level and intentionally shared with the Experiences
dashboard. They are served by the platform API, not the stays-api container.

| Frontend function (`settingsApi.ts`) | Method + path | Backend handler | State |
| --- | --- | --- | --- |
| `fetchCurrentUser` | `GET /users/me` | `userController.getMe` | Exists |
| `updateCurrentUser` | `PATCH /users/updateMe` | `userController.updateMe` | Exists |
| `uploadSupplierLogo` | `POST /suppliers/logo` | `supplierController.uploadLogo` | Exists |
| `fetchBusinessProfile` / `updateBusinessProfile` | `GET`/`PATCH /travioghana/supplier/settings/business-profile` | `supplierSettingsController` | Exists |
| `fetchNotificationPreferences` / `updateNotificationPreferences` | `GET`/`PUT /travioghana/supplier/settings/notification-preferences` | `supplierSettingsController` | Exists |
| `fetchNotificationRecipients` + create/update/resend/remove | `/travioghana/supplier/settings/notification-recipients` | `supplierSettingsController` | Exists |
| `fetchTaxInfo` / `updateTaxInfo` | `GET`/`PATCH /travioghana/supplier/settings/tax-info` | `supplierSettingsController` | Exists |
| `fetchPayouts` | `GET /finance/payouts/requests` + `GET /finance/summary` | `staysFinanceController` | Existing Stays endpoints; no longer reads tour payouts |
| `fetchTeamMembers` + invite/resend/remove/role/direct-add | `/travioghana/supplier/settings/team/...` | `teamController` | Exists |
| `changeStaysPassword` | `PATCH /auth/change-password` | `authController.changePassword` | Exists |

## Backend routes without a current frontend caller

These are implemented and tested but not yet consumed by the Stays UI. They are
listed so a new page can adopt them without adding route work.

- `GET /bookings/:id`
- `GET /properties/:id/rate-plans`
- `GET /properties/:id/calendar`
- `PATCH /properties/:id/rate-plans/:planId/guest-pricing`
- `PATCH /properties/:id/rate-plans/:planId/child-pricing`
- `GET/POST/PATCH/DELETE /properties/:id/restriction-rules`
- `GET/POST/PATCH/DELETE /properties/:id/value-adds`
- `GET /conversations/unread-count`
