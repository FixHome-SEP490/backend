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
| `wallet.technician_cooperation_security_reserve_vnd` | `0` | Mức khoản bảo đảm (VND), từ 0 đến 100.000.000. Chỉ để hiển thị (D01 chưa có mức thật). |
| `technician.cooperation_reserve_live` | `off` | Giữ tiền thật. Admin hiện chỉ chọn được `off`, cho tới khi D01–D03 được chốt. |

Admin sửa các khóa này qua `PATCH /admin/config/:key` có sẵn.

## 1. API cho KTV (app, vai trò TECHNICIAN)

| Route | Body | Trả về |
|---|---|---|
| `GET /technicians/me/cooperation` | — | `CooperationMine` (mục 1.1) |
| `POST /technicians/me/cooperation/exit-preview` | `{reasonCode: TEMPORARY_BREAK\|CHANGE_JOB\|OTHER, reasonText?}`. `reasonText` 5–500 ký tự, bắt buộc khi `OTHER` | `{previewId, expiresAt, policyVersion, reasonCode, reasonText, obligations, reserve}` |
| `POST /technicians/me/cooperation/exit-confirm` | `{previewId, acceptedPolicyVersion, requestId: UUIDv4}` | `{data: ExitReceipt, meta: {replayed}}` |
| `GET /technicians/me/cooperation/receipts/:episodeId` | — | `ExitReceipt`. Chỉ chủ biên nhận xem được, người khác nhận 404. |
| `POST /technicians/me/cooperation/return-requests` | `{reason (10–2000 ký tự), requestId: UUIDv4}` | `{data: ReturnRequest, meta: {replayed}}` |

Bản xem trước sống 15 phút và không gây thay đổi gì. Khi xác nhận, máy chủ đọc lại mọi thứ dưới khóa. Nếu ý nghĩa đã khác bản xem trước (có việc mới nhận, cấu hình đổi, khoản bảo đảm đổi kết quả) thì trả 409 `COOPERATION_PREVIEW_STALE`.

App xử lý như sau:
- Khi nhận 409 `COOPERATION_PREVIEW_STALE`: tạo bản xem trước mới và cho KTV xem lại.
- Khi mất phản hồi: đọc lại `GET me/cooperation`, không tự gửi lại.
- Khi KTV bấm lại: dùng **đúng** `requestId` cũ. Máy chủ trả cùng biên nhận với `replayed: true`.

### 1.1 `CooperationMine`

```
{
  state: 'ACTIVE' | 'EXITED',
  version,
  policyVersion: '2026-12',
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
- `reserve` trong bản xem trước = `{ status: NOT_APPLIED|QUOTED|UNKNOWN, amountVnd, live, sufficient }`.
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
| `COOPERATION_RETURN_OPEN` | Đã có yêu cầu đang chờ, hoặc KTV đang hợp tác |
| `COOPERATION_VERSION_CHANGED` | Sai `expectedVersion`, yêu cầu đã được xét, hoặc lần dừng không còn |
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
  - Lệnh dừng: `User FOR UPDATE → technician_cooperations → Wallet → reserve`.
  - Các đường giao việc: `Booking → … → User`.
- Kết quả là chỉ có 2 khả năng:
  - Dừng trước: đường giao việc từ chối.
  - Giao việc trước: việc đó thành nghĩa vụ cũ, bản xem trước bị coi là hết hạn và KTV phải xem lại.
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

## 6. Còn mở

- D02: thiếu số dư hoặc đang có lệnh rút chờ. Hiện xử lý bằng `OWNER_REVIEW`, không trừ tiền và không chặn việc dừng.
- D04: adapter Booking/Warranty chính thức và cách xử lý tranh chấp.
- D05: lời văn điều khoản (`policyVersion` hiện là `2026-12`) và thời gian lưu.
