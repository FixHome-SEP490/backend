# V3 C: Kỹ thuật viên dừng hợp tác và xin quay lại (hợp đồng API cho Web và Mobile)

Cập nhật 21/12/2026, nhánh `hoang_sm_r2`. Hướng đi do người phụ trách sản phẩm chốt ngày 21/12/2026.

## 0. Tóm tắt

- Kỹ thuật viên (KTV) dừng hợp tác theo 2 bước: xem trước, rồi xác nhận. Máy chủ cấp biên nhận (mã `EXIT-YYYY-NNNNNN`).
- Từ lúc dừng, không đường giao việc nào giao việc **mới** cho KTV đó.
- Đơn đang làm, bảo hành của đơn cũ và chat cũ vẫn chạy như bình thường.
- KTV gửi yêu cầu quay lại trên cùng hồ sơ. Quản lý dịch vụ (SM) duyệt, từ chối hoặc yêu cầu bổ sung.
- Mọi thứ nằm sau các cờ, mặc định **tắt**:

| Khóa cấu hình | Mặc định | Ý nghĩa |
|---|---|---|
| `technician.cooperation_exit_enabled` | `off` | `off` = không tạo được lần dừng mới. Đọc trạng thái, xem biên nhận, xin quay lại và màn SM vẫn chạy với dữ liệu đã có. |
| `wallet.technician_cooperation_security_reserve_vnd` | `0` | Mức khoản bảo đảm (VND), từ 0 đến 100.000.000. 0 = không giữ gì. |
| `technician.cooperation_reserve_live` | `off` | Giữ tiền thật (FH-13, PO 25/12/2026): `on`/`off`. Tắt chỉ chặn khoản giữ mới; khoản đang giữ vẫn được tính và trả đúng một lần. |

Admin sửa các khóa này qua `PATCH /admin/config/:key` có sẵn.

## 1. API cho KTV (app, vai trò TECHNICIAN)

| Route | Body | Trả về |
|---|---|---|
| `GET /technicians/me/cooperation` | — | `CooperationMine` (mục 1.1) |
| `GET /technicians/me/cooperation/obligations?kind=ORDER\|WARRANTY\|CLAIM&page=&limit=` (SM-07, tối đa 50/trang) | — | `{data: ObligationItem[], meta: {total, page, limit, totalPages, obligations, episodeId, obligationsClearedAt}}`. `ObligationItem = {kind, orderId, orderCode, claimId, status, dueAt, coverages[], canOpen, readOnly, blockedReason}`. Cùng điều kiện, lượt nghỉ và thời điểm với số đếm; bảo hành gom một dòng mỗi đơn; yêu cầu đã giao người khác chỉ xem. Lỗi đọc trả lỗi, không trả danh sách trống. |
| `POST /technicians/me/cooperation/exit-preview` | `{reasonCode: TEMPORARY_BREAK\|CHANGE_JOB\|OTHER, reasonText?}`. `reasonText` 5–500 ký tự, bắt buộc khi `OTHER` | `{previewId, expiresAt, policyVersion, reasonCode, reasonText, obligations, reserve}` |
| `POST /technicians/me/cooperation/exit-confirm` | `{previewId, acceptedPolicyVersion, requestId: UUIDv4}` | `{data: ExitReceipt, meta: {replayed}}` |
| `GET /technicians/me/cooperation/receipts/:episodeId` | — | `ExitReceipt`. Chỉ chủ biên nhận xem được, người khác nhận 404. |
| `POST /technicians/me/cooperation/return-requests` | `{reason (10–2000 ký tự), requestId: UUIDv4, episodeId?, returnRequestId?, expectedVersion?}`. Ba trường sau là tùy chọn (L06), xem mục 1.3 | `{data: ReturnRequest, meta: {replayed}}` |

Bản xem trước sống 15 phút và không gây thay đổi gì. Khi xác nhận, máy chủ đọc lại mọi thứ dưới khóa. Nếu ý nghĩa đã khác bản xem trước (có việc mới nhận, cấu hình đổi, khoản bảo đảm đổi kết quả, khoản giữ dùng chung đổi hoặc đã được trả lại) thì trả 409 `COOPERATION_PREVIEW_STALE`.

App xử lý như sau:
- Khi nhận 409 `COOPERATION_PREVIEW_STALE`: tạo bản xem trước mới và cho KTV xem lại.
- Khi mất phản hồi: đọc lại `GET me/cooperation`, không tự gửi lại.
- Khi KTV bấm lại: dùng **đúng** `requestId` cũ. Máy chủ trả cùng biên nhận với `replayed: true`.

### 1.1 `CooperationMine`

```
{
  state: 'ACTIVE' | 'EXITED',
  version,
  policyVersion: 'cooperation-exit-dev-v1',   // = terms.version
  terms: CooperationTerms,                    // V5, xem 1.2
  exitEnabled,
  canStartExit,
  canRequestReturn,
  currentReceipt: ExitReceipt | null,
  currentObligations: Obligations | null,   // null = chưa đọc được, KHÔNG phải "đã xong"
  returnRequest: ReturnRequest | null,       // yêu cầu mới nhất của lần dừng hiện tại
  hasOpenReturnRequest,
  pastReceipts: [{ episodeId, receiptNo, confirmedAt, endedAt }]
}
```

Các kiểu dữ liệu dùng chung:
- `Obligations = { activeOrders, activeWarranties, openClaims, observedAt }`.
- `ExitReceipt = { episodeId, receiptNo, confirmedAt, reasonCode, reasonText, policyVersion, obligationsAtConfirm: Obligations, obligationsClearedAt, endedAt, reserve }`.
- `reserve = { state: NONE|HELD|RELEASED|OWNER_REVIEW, amountVnd, live, quoteStatus: NOT_APPLIED|QUOTED|UNKNOWN, heldAt, releasedAt }`.
- `reserve` trong bản xem trước = `{ status: NOT_APPLIED|QUOTED|UNKNOWN, amountVnd, live, sufficient, sandbox, sharedHold }` (L06):
  - `sandbox: true` khi khoản giữ chỉ ghi trên sổ sandbox (tiền giả, không đụng ví). App hiện nhãn "Môi trường thử nghiệm".
  - `sharedHold = { id, amountVnd } | null`: khoản giữ `HELD` sẵn có mà lần dừng này sẽ dùng chung thay vì giữ thêm (chỉ khi `reserve_live` tắt). `amountVnd` là số của chính khoản giữ đó, không phải mức cấu hình mới.
  - Nếu khoản giữ này đổi hoặc được trả lại trước khi xác nhận, xác nhận trả 409 `COOPERATION_PREVIEW_STALE`.

### 1.2 Điều khoản có phiên bản (V5)

- `GET /technicians/me/cooperation` và `exit-preview` trả thêm `terms = { version, environmentLabel, title, sections: [{title, body}], confirmStatement }`. Nguồn: `cooperation-terms.ts` (nội dung SM-V5-2212/05). App hiện văn bản ngay trong ứng dụng, không cần URL.
- Bản hiện tại `cooperation-exit-dev-v1`, `environmentLabel = "Môi trường kiểm thử"`. Bản cho tài khoản thật là một phiên bản mới, có người phụ trách FixHome duyệt (D05).
- Bước 2 gửi `acceptedPolicyVersion = terms.version` đã hiện. Khác phiên bản hiện hành → 409 `COOPERATION_PREVIEW_STALE`, thông báo "Điều khoản đã được cập nhật. Vui lòng đọc lại trước khi xác nhận."; app tải lại và cho đọc lại, không tự xác nhận hộ.
- Biên nhận lưu `policyVersion` đã chấp nhận. Lần dừng trước V5 giữ `2026-12`.
- `ReturnRequest = { id, episodeId, status: REQUESTED|NEEDS_INFO|APPROVED|REJECTED, reason, publicNote, createdAt, decidedAt, version }`.

Gợi ý hiển thị:

| Giá trị | Câu hiển thị |
|---|---|
| `quoteStatus` hoặc `status` = `NOT_APPLIED` | "Chưa áp dụng" |
| `UNKNOWN` | "Chưa xác minh" |
| `state` = `HELD` | "Đang giữ" |
| `state` = `RELEASED` | "Đã trả lại" |
| `state` = `OWNER_REVIEW` | "FixHome đang xem xét" |

Khi yêu cầu ở trạng thái `NEEDS_INFO`, KTV trả lời bằng cách gửi lại `return-requests` với `requestId` mới. Yêu cầu cũ mở lại ở `REQUESTED` và `version` tăng thêm 1. Sau khi bị `REJECTED`, KTV gửi được một yêu cầu mới.

### 1.3 Chặn trả lời nhầm khi SM vừa xét (L06 b)

App mới gửi kèm những gì đang hiện trên màn hình, để câu trả lời không bị ghi vào một yêu cầu khác:
- `episodeId` = `currentReceipt.episodeId`.
- `returnRequestId` = `returnRequest.id` đang hiện.
- `expectedVersion` = `returnRequest.version` đang hiện.
- Lần gửi đầu (chưa có yêu cầu nào): chỉ gửi `episodeId`, không gửi hai trường sau.
- Gửi `returnRequestId` cùng `expectedVersion`. Mỗi yêu cầu mới trong một lần dừng đều bắt đầu từ `version` 0, nên chỉ riêng `version` có thể khớp nhầm sang yêu cầu khác.

Máy chủ kiểm dưới khóa (`User → technician_cooperations → return request`), sai một điều là trả 409 `COOPERATION_VERSION_CHANGED` và không ghi gì:
- lần dừng đang hiện đã kết thúc (ví dụ SM vừa APPROVE trong lúc KTV gõ) hoặc khác lần dừng hiện tại;
- yêu cầu mới nhất của lần dừng không phải `returnRequestId`;
- `version` của nó khác `expectedVersion`;
- không còn yêu cầu nào mà app lại gửi `returnRequestId`/`expectedVersion`.
- app chỉ gửi `episodeId` (tức là màn hình chưa thấy yêu cầu nào) mà lần dừng đã có yêu cầu đang mở (`REQUESTED` hoặc `NEEDS_INFO`), ví dụ gửi từ thiết bị khác: không mở lại, không ghi đè. Yêu cầu cũ đã `REJECTED` thì vẫn gửi yêu cầu mới được.

App nhận 409 này thì đọc lại `GET me/cooperation` và cho KTV xem trạng thái mới trước khi gửi.

Tương thích app cũ:
- Thiếu trường hoặc gửi `null` đều coi là không gửi, máy chủ không kiểm và trả lời như trước (`COOPERATION_RETURN_OPEN` khi đang có yêu cầu chờ hoặc KTV đang hợp tác).
- Các trường guard chỉ vào fingerprint khi có gửi. Cùng `requestId` gửi lại đúng nội dung thì `replayed: true`; cùng `requestId` nhưng khác `returnRequestId`/`expectedVersion` thì 409 `COOPERATION_COMMAND_REUSED`.

## 2. API cho SM (Web)

| Route | Quyền | Ghi chú |
|---|---|---|
| `GET /service-manager/technician-cooperation?state=EXITED\|RETURNED&returnStatus=NONE\|REQUESTED\|NEEDS_INFO\|APPROVED\|REJECTED&search&page&limit` | `technician_cooperation:read` (SM, Admin) | Mỗi KTV một dòng, là lần dừng mới nhất. Trả `{data, meta: {total, page, limit, totalPages}}`. |
| `GET /service-manager/technician-cooperation/:technicianId` | `technician_cooperation:read` | Chỉ đọc. Gồm các lần dừng (biên nhận + khoản bảo đảm), mọi yêu cầu quay lại kèm `internalNote` và `decidedBy`, và nghĩa vụ hiện tại. |
| `POST /service-manager/technician-cooperation/return-requests/:id/decision` | `technician_cooperation:decide` (chỉ SM) | Body `{decision: APPROVE\|REJECT\|NEEDS_INFO, publicNote?, internalNote?, expectedVersion, commandId: UUIDv4}`. `publicNote` 5–1000 ký tự, bắt buộc với REJECT và NEEDS_INFO. Trả `{data: ReturnRequest, meta: {replayed}}`. |

Mỗi dòng của danh sách có các trường: `technicianId`, `fullName`, `episodeId`, `receiptNo`, `confirmedAt`, `endedAt`, `reasonCode`, `obligationsAtConfirm`, `obligationsClearedAt`, `returnRequestId`, `returnStatus`, `returnRequestedAt`, `returnVersion`, `reserveState`, `reserveAmountVnd`.

Kết quả của từng quyết định:
- **APPROVE**: KTV trở về `ACTIVE`, lần dừng kết thúc. KYC, đình chỉ và trạng thái tài khoản giữ nguyên. Lời mời cũ không sống lại. Khoản bảo đảm giữ nguyên trạng thái, không tự trả lại.
- **REJECT**: KTV vẫn ở trạng thái dừng.
- Cả ba quyết định đều gửi thông báo `TECHNICIAN_RETURN_DECIDED` cho KTV (`referenceType: TECHNICIAN_COOPERATION`, `referenceId` = episodeId).

Khi hai SM xét cùng lúc, chỉ một người thành công. Người còn lại nhận 409 `COOPERATION_VERSION_CHANGED` và phải tải lại.

## 3. Mã lỗi (409, ở `error.code`)

| Mã | Khi nào |
|---|---|
| `COOPERATION_EXIT_DISABLED` | Cờ đang tắt |
| `COOPERATION_PREVIEW_STALE` | Bản xem trước hết hạn, khác phiên bản điều khoản, hoặc ý nghĩa đã đổi |
| `COOPERATION_ALREADY_EXITED` | KTV đã dừng hợp tác rồi |
| `COOPERATION_RETURN_OPEN` | Đã có yêu cầu đang chờ, hoặc KTV đang hợp tác (lời gọi không kèm trường guard) |
| `COOPERATION_VERSION_CHANGED` | SM: sai `expectedVersion`, yêu cầu đã được xét, hoặc lần dừng không còn. KTV (có gửi guard, mục 1.3): lần dừng đã kết thúc hoặc khác, yêu cầu mới nhất không phải `returnRequestId`, `version` đã đổi, hoặc chỉ gửi `episodeId` mà đã có yêu cầu đang mở |
| `COOPERATION_COMMAND_REUSED` | `requestId`/`commandId` đã dùng với nội dung khác |
| `TECHNICIAN_COOPERATION_EXITED` | SM mời chủ động hoặc gán bảo hành cho KTV đã dừng |

Các đường giao việc khác vẫn trả lý do "không đủ điều kiện" như trước.

## 4. Chặn nhận việc mới (C02)

- Điều kiện chặn nằm ở `technicianEligibility()` và bản bulk, đặt ngay sau bước kiểm tài khoản ACTIVE. Vì vậy mọi đường dùng hàm này đều chặn: danh sách ứng viên, shortlist, kích hoạt lời mời kế, nhận lời mời, SM gán, SM override, SM thay thợ, gán lại khi gián đoạn, SM mời chủ động.
- Trường hợp `keepingExistingOrder` (dời lịch của đơn đang giữ, bảo hành do chính thợ gốc làm) **không** bị chặn.
- Đã vá hai chỗ hở:
  - SM mời chủ động: nay khóa dòng `users` của KTV (FOR SHARE) trước khi kiểm.
  - SM gán bảo hành: danh sách KTV loại người đã dừng, trừ KTV đã làm đơn đó; khi gán thì kiểm lại dưới khóa User.
- Thứ tự khóa:
  - Lệnh dừng: `User FOR UPDATE → technician_cooperations → Wallet → reserve/khoản giữ (security hold)`. Xác nhận khóa khoản giữ dùng chung trước khi so ý nghĩa với bản xem trước.
  - Gửi yêu cầu quay lại và SM xét: `User FOR UPDATE → technician_cooperations → return request`.
  - Các đường giao việc: `Booking → … → User`.
- Kết quả là chỉ có 2 khả năng:
  - Dừng trước: đường giao việc từ chối.
  - Giao việc trước: việc đó thành nghĩa vụ cũ, bản xem trước bị coi là hết hạn và KTV phải xem lại.
- Lời mời do khách tạo và kích hoạt lời mời kế chỉ đọc điều kiện (không khóa User). Nếu lệnh dừng xen vào giữa, lời mời vẫn được tạo nhưng bước nhận lời mời (khóa User rồi kiểm) từ chối. Nhận lời mời là mốc quyết định, không phải giao diện.
- Test PG cô lập: `test/technician-cooperation.e2e-spec.ts`, chỉ chạy ở CI.

## 5. Nghĩa vụ cũ và khoản bảo đảm (C03, C04)

- Nghĩa vụ đọc từ dữ liệu:
  - đơn có phân công còn hiệu lực ở `accepted`/`en_route`/`under_repair`;
  - đơn còn bảo hành `active` chưa hết hạn mà KTV là phân công cuối;
  - claim của KTV ở trạng thái còn mở.
- Đọc lỗi thì không bao giờ coi là "đã xong".
- Job nền đánh dấu `obligationsClearedAt` khi cả ba số bằng 0, và trả lại khoản bảo đảm đang `HELD` đúng một lần. D04 (adapter chính thức, xử lý tranh chấp) chưa chốt.
- Ví (`GET` wallet summary) thêm trường `securityReserveHeld`.
  - `withdrawableBalance = max(balance − pending − minimum − securityReserveHeld, 0)`. Lệnh rút cũng kiểm như vậy.
  - D03: khoản giữ **không** tính vào điều kiện số dư tối thiểu để nhận việc.
  - Với cờ hiện tại, giá trị này luôn là 0.

### 5.1 Phạm vi nghĩa vụ theo lượt nghỉ và hàng đợi (V6)

- COOP-03: nghĩa vụ của một lượt nghỉ chỉ gồm đơn mà KTV được phân công trước hoặc đúng lúc xác nhận lượt đó: đơn đang làm, bảo hành còn hạn khi KTV là phân công cuối, và yêu cầu bảo hành còn mở (kể cả mở muộn) trên các đơn đó. Đơn nhận sau khi quay lại không kéo dài lượt cũ. Bản xem trước vẫn đếm mọi việc tới hiện tại. `currentObligations` (KTV và SM) theo lượt hiện hành.
- COOP-02: job nền quét các lượt chưa xong theo vòng (keyset `confirmed_at, id`, mỗi lần 50, hết thì quay lại lượt cũ nhất). Lượt cũ còn việc không chặn lượt mới đã xong. Đọc lỗi giữ nguyên lượt; chạy lại không gỡ giữ lần hai (khóa dòng + `obligations_cleared_at`). Không đổi schema.
- Tiền: không đổi. Mức bảo đảm 0, `reserve_live` off.



- D02: thiếu số dư hoặc đang có lệnh rút chờ. Hiện xử lý bằng `OWNER_REVIEW`, không trừ tiền và không chặn việc dừng.
- D04: adapter Booking/Warranty chính thức và cách xử lý tranh chấp.
- D05: lời văn điều khoản cho tài khoản thật và thời gian lưu. DEV dùng `cooperation-exit-dev-v1`.

## 7. Bật trên DEV (V5)

- Chỉ người có quyền Admin bật, ở màn Cấu hình hệ thống (`PATCH /admin/config/technician.cooperation_exit_enabled`), khóa `technician.cooperation_exit_enabled` = `on`. Không sửa DB tay. Tắt lại = `off`; tắt không đảo các lần dừng đã có.
- Khoản bảo đảm dùng khóa riêng `wallet.technician_cooperation_security_reserve_vnd` (không phải ngưỡng số dư tối thiểu, không hardcode). DEV đặt 100.000 nếu Admin chưa đặt.
- FH-13 (PO 25/12/2026): `technician.cooperation_reserve_live` chọn được `on`. Mỗi thợ một khoản `technician_security_holds` ledger `LIVE` dùng chung cho mọi lần dừng; chỉ giảm số rút được (`securityHold {heldVnd, withdrawableVnd}` trong ví), không đổi số dư, không ghi `wallet_transactions`. Thiếu tiền: `OWNER_REVIEW`, vẫn dừng được, không ghi nợ. Khoản sandbox không thay cho khoản thật. Thứ tự khóa: User → cooperation → Wallet → hold; lệnh rút khóa User (KEY SHARE) → Wallet rồi đọc khoản giữ.
- Deploy DEV chạy một lần `uat25-activation-dev-release.js` (`UAT25_DEV_ACTIVATION=1`) sau khi container mới chạy: bật các cờ UAT 25/12, ghi audit `UAT25_DEV_ACTIVATION` làm dấu; lần sau không ghi đè giá trị Admin đã sửa.
- SM duyệt quay lại chỉ trên đúng lần dừng hiện tại (`currentEpisodeId` = `episodeId` của yêu cầu). Duyệt không động KYC, trạng thái tài khoản, khoản bảo đảm; thợ dùng hồ sơ cũ.
