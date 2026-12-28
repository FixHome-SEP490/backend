# Hợp đồng SM R2 giai đoạn 2 (bản nháp chờ duyệt)

Trạng thái: **ĐÃ DUYỆT 18/12/2026 kèm điều kiện (bản này đã sửa theo điều kiện).** D02 vẫn BLOCKED chờ chốt quyền. Base `hoang_sm_r2` (dev 821da20 + W1). Viết 18/12/2026 theo gói SM-R2-1812 (01 §B, 03 §C05–C06, 04 §3–4).

B01/B03 theo phương án (a) đã chốt: khách đồng ý thì ca vẫn mở và chat vẫn dùng được, tới khi KTV mới nhận lời mời và SM đóng ca.

Sau khi duyệt, Web code đúng tên route, trường, enum và mã lỗi trong file này. Muốn đổi tên thì phải sửa file và duyệt lại.

Mỗi lát (B, D02, D01, C05, C06) có migration riêng và bật riêng. Lát nào chưa duyệt thì không có route và không có nút.

## 0. Luật chung cho mọi lệnh ghi mới

**Body chung.**
- `commandId`: UUID v4, client sinh một lần cho mỗi ý định bấm.
- `expectedVersion`: số nguyên ≥ 0, 0 là hợp lệ.
  - Lệnh của SM dùng `workflowVersion` của ca (đọc từ workbench).
  - Lệnh của khách dùng `version` của phương án.
  - C05 không có `expectedVersion`, xem C05.

**Receipt.** 200/201, `data` = `{ receipt, case }`.
- `receipt` = `{ commandId, kind, caseId, outcome, caseVersion, at }`, thêm id riêng của lát (ví dụ `proposalId`).
- `case` là DTO đúng vai người gọi:
  - SM/Admin: workbench `GET /support/cases/:id/workbench`.
  - Khách/KTV: `MySupportCaseDto`.

**Gửi lại cùng `commandId`.**
- Cùng nội dung: trả lại đúng receipt cũ, `meta.replayed: true`, không ghi gì. Vẫn đúng sau khi ca đã đóng.
- Khác nội dung (fingerprint gồm route, ca, vai và các trường body): 409 `SUPPORT_COMMAND_REUSED`.

**Mã lỗi.** Cùng khuôn với mọi lỗi hiện nay (`src/common/filters/http-exception.filter.ts`): body là `{ success: false, statusCode, error: { code, message }, timestamp, path }`.
- Đường dẫn trường: body `error.code`; với axios là `response.data.error.code`. HTTP status ở `response.status` (cũng có ở `response.data.statusCode`).
- `error.message` là câu tiếng Việt hiển thị được, nhưng client rẽ nhánh theo `error.code`, không theo `message`.
- Không đặt thông tin cần thiết vào `details`: lỗi mới không dùng `details`; client không đọc `details`.

| Mã | HTTP | Nghĩa | Client làm gì |
|---|---|---|---|
| `SUPPORT_CASE_VERSION_CHANGED` | 409 | `expectedVersion` cũ. Không ghi gì. | Đọc lại, cho bấm lại bằng lệnh mới. **Không tự replay.** |
| `SUPPORT_CASE_NOT_OWNER` | 409 | SM không còn là chủ ca. | Hạ quyền ghi, đọc lại. |
| `SUPPORT_ACTION_UNAVAILABLE` | 409 | Ca, đơn hoặc phương án không còn đủ điều kiện, ví dụ đơn đã đổi trạng thái. Không ghi gì. | Đọc lại. Không hiện nút khi capability đọc được là false. |
| `SUPPORT_COMMAND_REUSED` | 409 | `commandId` đã dùng cho nội dung khác. | Sinh `commandId` mới sau khi người dùng bấm lại. |
| 403 / 404 | | Không có quyền / không thấy ca. | Báo chung, không lộ dữ liệu ca khác. |

**Thứ tự khóa trong transaction.** Booking → ServiceOrder → SupportCase → bản ghi con của lát (phương án, pause, …), cùng thứ tự với code hiện hành. Kiểm lại actor, quan hệ, phiên bản và điều kiện sau khi đã khóa.

**Audit và thông báo.**
- Audit ghi trong cùng transaction.
- Thông báo chỉ phát sau commit, và không chứa nội dung phương án, ghi chú hay ảnh.

**Capability.** Server phát cờ cho từng nút: workbench cho SM, `MySupportCaseDto` cho khách. Client không tự suy điều kiện bật nút.

**Không đổi ở mọi lát.**
- Tiền, phí, ưu đãi, phạt, hoàn tiền.
- VisitGroup, bảo hành, V4, booking chat.
- Nút legacy `resolve-interruption` / `CLOSE_FOR_REBOOK`: chạy riêng, không gắn vào luồng mới.
- Mobile native.

**Migration.**
- Mỗi lát một migration chỉ thêm, kèm script `*-dev-release.ts` và bước `ci.yml` như A01.
- Bảng mới bật RLS và thu quyền `anon`/`authenticated`.
- `down` từ chối khi đã có dữ liệu.

**Enum công khai thêm giá trị, không đổi giá trị cũ.**
- `waitingOn`: thêm `technician`.
- `nextStep`: thêm `CONFIRM_PROPOSAL`, `WAIT_FOR_TECHNICIAN`, `VIEW_NEW_ORDER`.
- `readOnlyReason` của chat: thêm `technician_replaced`.
- Workbench `nextAction`: thêm `WAIT_CUSTOMER_DECISION`, `CONTACT_AFTER_DECLINE`, `FOLLOW_UP_REBOOK`, `CONFIRM_AND_CLOSE`.
- Client cũ (đã kiểm lại 18/12):
  - Mobile dev 826beef: an toàn, không ném lỗi.
    - `normalizeMine` đổi `waitingOn`/`nextStep` lạ thành null (`src/api/support-cases.api.ts:159-160`); chữ "đang chờ ai" rơi về suy theo `status` (`support-case-copy.ts:15-19`).
    - Chat: `readOnlyReason` lạ thành null (`src/api/support-chat.api.ts:60,94`). `canSend` false nên ẩn ô nhắn, nhưng dòng chữ là "Yêu cầu đã đóng…" (`SupportChatScreen.tsx:231`): sai chữ với `technician_replaced`, không vỡ.
    - Mobile cũ không có nút đồng ý/từ chối phương án: khách chỉ thấy "FixHome đang xử lý". Mobile native ngoài phạm vi lát này.
  - Web DEV 51eb041: **VỠ**. Một `readOnlyReason` hoặc `nextAction` lạ làm hỏng cả khối chat hoặc workbench. Web đã sửa ở `3af0ac3` (hoang_sm_ux).

**Thứ tự release (bắt buộc).** Web có `3af0ac3` hoặc mới hơn phải lên DEV **trước** khi Backend giai đoạn 2 lên DEV. Chỉ từ lúc đó Backend mới được phát các giá trị mới: `CONFIRM_PROPOSAL`, `WAIT_FOR_TECHNICIAN`, `VIEW_NEW_ORDER`, `waitingOn: technician`, `technician_replaced` và các `nextAction` mới. Merge PR Backend giai đoạn 2 vào dev khi Web chưa lên là chặn release.

## 1. B01/B03 · Khách đồng ý trước khi đặt lại (phương án a)

### 1.1 Dữ liệu (migration `1797900000000-SupportCaseRebookProposals`)

**Bảng `support_case_rebook_proposals`.**
- Định danh và liên kết:
  - `id` uuid PK.
  - `case_id`, `service_order_id`, `booking_id`, `customer_id`, `previous_technician_id` (uuid NOT NULL). Server khóa các trường này từ đối tượng thật lúc gửi phương án.
- Trạng thái:
  - `status` varchar CHECK `PENDING|ACCEPTED|DECLINED|INVALIDATED`.
  - `version` int NOT NULL DEFAULT 1, tăng mỗi lần đổi trạng thái.
- Nội dung: `public_reason` varchar(500) NOT NULL. Là chữ khách đọc; không chứa giá hay tiền.
- Lần gửi:
  - `proposed_by`, `proposed_at`.
  - `propose_command_id` uuid UNIQUE, `propose_fingerprint` char(64).
- Quyết định (nullable cho tới khi có):
  - `decided_by`, `decided_at`.
  - `decision_command_id` uuid UNIQUE NULL, `decision_fingerprint`.
  - `decline_note` varchar(500) NULL. Khách ghi, chỉ SM đọc.
- Vô hiệu: `invalidated_reason` varchar CHECK `MANAGER_WITHDREW|CASE_CLOSED` NULL.
- Chỉ mục duy nhất một phần:
  - một `PENDING` mỗi ca;
  - một `ACCEPTED` mỗi ca, vì đồng ý chỉ một lần.

**Cột mới `support_cases.rebook_service_order_id`** uuid NULL REFERENCES service_orders(id).
- Đơn mới, có đúng một, sau khi KTV mới nhận lời mời.
- `service_order_id` gốc và `technician_id` của ca không đổi.

### 1.2 Lệnh và đọc

| Lệnh | Actor và quyền | Body | Kết quả |
|---|---|---|---|
| `POST /support/cases/:id/rebook-proposals` | SM, `support:resolve` + `support:read_all`, đúng `assignedManagerId`. Ca `in_review`, không `escalate_admin`. | `commandId`, `expectedVersion` (workflowVersion ca), `publicReason` 10–500 | 201. `receipt.kind = REBOOK_PROPOSED`, `proposalId`, `proposalVersion: 1`. Ca: `workflowVersion + 1`. **Đơn, thợ, tiền giữ nguyên.** |
| `POST /support/cases/:id/rebook-proposals/:proposalId/withdraw` | SM chủ ca, phương án `PENDING` | `commandId`, `expectedVersion` | Phương án `INVALIDATED` (`MANAGER_WITHDREW`). Không đổi đơn. |
| `POST /support/cases/mine/:id/rebook-proposals/:proposalId/accept` | Khách của ca (`customerId` ca = `customerId` booking = actor), `order:read_related` | `commandId`, `expectedVersion` (version phương án) | 200. `receipt.kind = REBOOK_ACCEPTED`, `proposalVersion`, `rebookBookingId`. Hiệu lực ở 1.3. |
| `POST /support/cases/mine/:id/rebook-proposals/:proposalId/decline` | Khách của ca | `commandId`, `expectedVersion`, `note?` ≤ 500 | 200. Phương án `DECLINED`. **Đơn, thợ, lịch, tiền giữ nguyên.** Không tạo nguồn đặt lại. |
| `POST /support/cases/:id/close-rebook` | SM chủ ca | `commandId`, `expectedVersion`, `outcome: REBOOKED\|NOT_REBOOKED`, `publicNote` 10–500 | Ca `resolved`, `resolutionCode` = `rebooked_after_consent` hoặc `rebook_not_completed`. Phương án `PENDING` (nếu có) thành `INVALIDATED` (`CASE_CLOSED`). Chat chuyển chỉ đọc (`case_closed`). |

**Điều kiện gửi phương án (đã chốt).** Đúng điều kiện `CLOSE_FOR_REBOOK` của nút legacy ở `technician-assignment.service.ts` (interruptionOptions), tức là:
- ca `technician_replacement` hoặc `requestIntent = stop_or_replace`, đang mở;
- đơn đang sửa (hoặc đang đến, với ca đổi thợ);
- chưa yêu cầu hoàn tất; không có hóa đơn, thanh toán, ưu đãi, báo giá đang mở; không có ca dừng/đổi thợ khác đang mở.

Thêm:
- ca có `serviceOrderId`;
- KTV của ca:
  - ca có `technicianId` (KTV mở ca; khách mở qua `stop-replace-request`; khách mở `POST /support/cases` khi đơn đã có thợ): KTV đang giữ đơn phải trùng `technicianId` của ca. Đây là trường hợp thường gặp.
  - ca có `technicianId = null` (khách mở khi đơn chưa có thợ, sau đó mới có thợ): `previous_technician_id` lấy từ phân công đang hoạt động của đơn, đọc dưới khóa trong transaction gửi phương án. Điều kiện legacy được xét với KTV đó. Ca **giữ `technicianId = null`** và không có kênh KTV;
- đơn còn chuyển được sang `cancelled` theo state machine;
- đơn không có biên nhận dừng tại nhà khách (luồng đó có đường riêng);
- booking không thuộc VisitGroup. VisitGroup ngoài phạm vi, trả `SUPPORT_ACTION_UNAVAILABLE`.

**`close-rebook`.**
- `REBOOKED` chỉ hợp lệ khi `rebook_service_order_id` đã có.
- `NOT_REBOOKED` chỉ dùng cho phương án `DECLINED` và chưa có đơn mới (FINAL F03). Phương án `ACCEPTED` chưa có đơn mới thì ca giữ mở, không chốt `NOT_REBOOKED`, không tự hết hạn.
- Không chốt khi phương án còn `PENDING`: SM rút phương án trước.
- Không đi qua `resolve` chung, vì `resolve` có nhánh tiền.

**Đọc.**
- `MySupportCaseDto` thêm `rebookProposal`:
  - Khách: `{ id, status, version, publicReason, proposedAt, decidedAt, canAccept, canDecline, acceptUnavailableReason }` hoặc `null`.
  - `canAccept` (A01, V3) đọc cùng điều kiện với lệnh `accept` (không khóa): ca `IN_REVIEW`, người phụ trách vẫn là SM đã gửi, đơn/booking khớp, không có tạm dừng an toàn, KTV đang giữ đơn vẫn là KTV của phương án, điều kiện legacy còn cho phép. Lệnh vẫn kiểm lại dưới khóa.
  - `canDecline` độc lập: phương án `PENDING` trên ca đang mở luôn từ chối được.
  - `acceptUnavailableReason`: câu công khai khi phương án còn chờ nhưng chưa đồng ý được; `null` trong trường hợp còn lại. Trường mới, client cũ bỏ qua.
  - KTV luôn `null`.
  - Thêm `rebookServiceOrderId` (chỉ khách, chỉ khi `VIEW_NEW_ORDER`). `rebookBookingId` giữ nghĩa của W1.
- Workbench SM thêm:
  - `rebookProposal: { id, status, version, proposedAt, decidedAt, invalidatedReason, declineNote } | null`;
  - `rebookServiceOrderId`;
  - `canProposeRebook`, `canWithdrawProposal`, `canCloseRebook`.

### 1.3 Khách đồng ý: một transaction

1. **Khóa và kiểm.**
   - Khóa theo thứ tự Booking → ServiceOrder → SupportCase → phương án.
   - Kiểm lại: actor; phương án `PENDING` và đúng version; ca `in_review` và chủ ca không đổi; liên kết ca/đơn/booking/khách khớp bản ghi phương án; KTV đang giữ vẫn là `previous_technician_id`; đơn còn chuyển được sang `cancelled`; vẫn không có dừng tại nhà khách.
   - Sai bất kỳ điều nào: 409 `SUPPORT_ACTION_UNAVAILABLE`, không ghi gì, phương án vẫn `PENDING`.
2. **Điều chỉnh đơn cũ đúng như nhánh `CLOSE_FOR_REBOOK` hiện hành** (tách thành helper dùng chung, không đổi hành vi legacy). Trước khi điều chỉnh, xét lại đầy đủ điều kiện legacy dưới khóa (phí, cọc, ưu đãi, hóa đơn, thanh toán, báo giá). Helper chỉ gồm phần ghi, phần kiểm giữ nguyên ở chỗ cũ:
   - đơn `cancelled`, totals 0;
   - yêu cầu chi phí phát sinh đang chờ thành `cancelled`;
   - `closeBookingForCancelledOrder`;
   - gỡ phân công KTV;
   - `OrderStatusHistory`.
   - `Cancellation` ghi `actor = customer`, `actorUserId` = khách, `strikeApplied = false`, `compensationStatus = NOT_ELIGIBLE`, `reason = SUPPORT_REBOOK_CONSENT` (mã cố định). **Không giả danh SM, không phạt khách.**
   - Chỗ đọc Cancellation đã rà (grep `Cancellation`, `cancellations`):
     - `isPriorityBoostEligible` (service-orders.service.ts): khách hủy lúc đơn đang sửa thì đủ điều kiện Boost cho thợ. **Loại** bản ghi `SUPPORT_REBOOK_CONSENT` (trả false), không sửa actor.
     - `getCancellations` (bảng huỷ của SM/Admin): chỉ hiển thị; `boostEligible` dùng cùng hàm nên tự loại.
     - `technician-eligibility.ts`: chỉ đếm `actor = technician`, không ảnh hưởng.
     - Dashboard: chỉ đếm `reason = NO_DEPARTURE`, không ảnh hưởng.
     - `assertCancelSnapshot`: chỉ đọc bản ghi mới nhất để nhận lệnh huỷ lặp của chính người huỷ, không ảnh hưởng.
     - Strike/điểm uy tín đi theo bảng riêng; `strikeApplied = false` nên không tạo strike.
3. **Cập nhật phương án và ca.**
   - Phương án `ACCEPTED`: quyết định, actor, thời điểm, fingerprint, `version + 1`.
   - Ca **giữ `in_review`**, chủ ca giữ nguyên, `workflowVersion + 1`.
   - `resolutionCode` của ca không đổi, nên luồng legacy `RESOLVED + interrupted_for_rebook` không bị chạm.
4. **Audit** `SUPPORT_REBOOK_PROPOSAL_ACCEPTED` trong transaction.
5. **Sau commit, thông báo không kèm nội dung phương án:**
   - SM chủ ca: "Khách đã đồng ý phương án của hồ sơ #…".
   - KTV cũ: "Công việc của đơn #… đã dừng theo xác nhận của khách". Không kèm lý do hay nội dung phương án. Ca có `technicianId = null` thì báo `previous_technician_id`.

### 1.4 Đặt lại và lời mời KTV

**Đặt lại.** Khách chọn lịch và thợ bằng luồng sẵn có, không thêm route:
- `GET /bookings/:rebookBookingId/interruption-draft`, rồi `POST /bookings/:id/interruption-rebook`.
- `buildInterruptionDraft` thêm **một nhánh nguồn mới**. Nguồn hợp lệ khi:
  - ca `in_review`;
  - có phương án `ACCEPTED` đúng `booking_id`;
  - đơn `cancelled`;
  - khách là chủ ca.
- Nhánh legacy giữ nguyên điều kiện.
- `interruption_rebook_sources.source_case_id` trỏ về ca này, như hiện nay.
- KTV cần loại trừ (`previousTechnicianId` của bản nháp) lấy từ `previous_technician_id` của phương án, đúng cả khi ca có `technicianId = null`.
- Đường đặt lại thường `POST /bookings/:id/rebook` trả 409 `ORDER_INVALID_TRANSITION` cho đơn dừng theo đồng ý, như với đơn legacy `interrupted_for_rebook`, vì đường thường sẽ mời lại đúng KTV vừa bị thay. Client mở bản nháp theo `rebookBookingId`.

**KTV nhận lời mời.** Trong cùng transaction nhận lời mời hiện có (`invitations.service.ts` assignOrder, và đường nhận chủ động ở `technician-assignment.service.ts`), ngay sau khi có ServiceOrder của booking mới:
- Nếu booking này là `target_booking_id` của một nguồn trỏ tới ca có phương án `ACCEPTED`, và `rebook_service_order_id` của ca đang null: ghi `rebook_service_order_id` = id đơn mới, `workflowVersion + 1`, audit `SUPPORT_REBOOK_ORDER_LINKED`.
- Thông báo SM sau commit.
- Nhận lại cùng đơn (đổi thợ trên booking mới) thì giữ nguyên id.
- Không bao giờ ghi đè một id khác. Nếu gặp: bỏ qua, ghi audit, nhận lời mời vẫn thành công.
- Handler consent **không tạo đơn và không gán thợ.**

### 1.5 Tiến độ hiển thị

| Trạng thái | Khách: `waitingOn` / `nextStep` | KTV của ca (`technicianId`) | Workbench SM `nextAction` |
|---|---|---|---|
| Phương án `PENDING` | `customer` / `CONFIRM_PROPOSAL` | `fixhome` / `BEING_HANDLED` | `WAIT_CUSTOMER_DECISION` |
| `DECLINED` (chưa có phương án mới) | `fixhome` / `BEING_HANDLED` | `fixhome` / `BEING_HANDLED` | `CONTACT_AFTER_DECLINE` |
| `ACCEPTED`, chưa đặt lại | `customer` / `CONFIRM_REBOOK` + `rebookBookingId` (chỉ khi bản nháp dựng được, như W1) | `none` / `VIEW_RESULT` | `FOLLOW_UP_REBOOK` |
| Đã đặt lại, chờ KTV nhận | `technician` / `WAIT_FOR_TECHNICIAN` | `none` / `VIEW_RESULT` | `FOLLOW_UP_REBOOK` |
| Có `rebook_service_order_id` | `fixhome` / `VIEW_NEW_ORDER` + `rebookServiceOrderId` | `none` / `VIEW_RESULT` | `CONFIRM_AND_CLOSE` |
| Ca đóng | `none` / `VIEW_RESULT` | `none` / `VIEW_RESULT` | `CLOSED` |

Kể từ `ACCEPTED`, KTV cũ thấy `VIEW_RESULT`: việc của KTV cũ đã xong từ lúc khách đồng ý.

**Khách đồng ý nhưng không đặt lại.**
- Không có cron.
- Workbench hiện `FOLLOW_UP_REBOOK`; SM liên hệ (C05). Ca giữ mở cho tới khi có đơn mới rồi chốt `REBOOKED`; không chốt `NOT_REBOOKED` từ `ACCEPTED` (FINAL F03). Cần chốt nguồn đã hết hạn thì phải có chính sách riêng.
- Đơn cũ đã điều chỉnh từ lúc khách đồng ý, nên không có gì để hoàn tác.

### 1.6 Chat

- **Kênh `customer`:** mở suốt quá trình, tới khi ca đóng.
- **Kênh `technician` (KTV cũ):** chỉ có khi ca có `technicianId`. Từ lúc phương án `ACCEPTED`, cả hai phía chỉ đọc với `readOnlyReason: technician_replaced`. Ca có `technicianId = null` không có kênh này, nên luật này không áp dụng.
  - Thứ tự xét: `case_closed` trước, rồi `technician_replaced`, rồi các lý do cũ.
  - Gửi tin kiểm dưới khóa FOR SHARE như hiện nay, nên lệnh đồng ý và tin gửi cùng lúc không lọt.
- **KTV mới:** không có kênh trong ca này; làm việc qua đơn mới và booking chat.
- **KTV cũ:** vẫn đọc ca và lịch sử chat (A06).

### 1.7 Test bắt buộc khi code (BE-04/05/06)

**BE-04 — `PENDING` và `DECLINED`.**
- Đọc lại đơn, thợ, tiền, booking: không đổi.
- Không có booking hoặc đơn mới.
- Hai fixture độc lập.

**BE-05 — đồng ý.**
- Hồi quy: legacy `CLOSE_FOR_REBOOK` cho cùng kết quả (các ghi vào đơn, booking, chi phí phát sinh, Cancellation, phân công, lịch sử, ca) trước và sau khi tách helper.
- `isPriorityBoostEligible` trả false cho bản ghi `SUPPORT_REBOOK_CONSENT`.
- Đồng ý đúng một lần. Bấm lại cùng `commandId` trả receipt cũ.
- Phiên bản cũ: 409, không ghi một phần.
- Đơn đổi trạng thái giữa chừng: 409 và phương án vẫn `PENDING`.

**BE-06 — đặt lại và lời mời.**
- Bản nháp mới chỉ mở qua phương án `ACCEPTED`. Legacy không đổi.
- Lời mời `PENDING`: ca chưa có `rebook_service_order_id`.
- KTV nhận: đúng một id.
- Contract DTO → UI với ca do KTV mở (không có `resolutionCode`).

**PostgreSQL cô lập** (đã có: `test/sm-r2.e2e-spec.ts`, bước CI `Isolated SM R2 PostgreSQL gate`):
- hai thứ tự đồng ý và gửi tin chat: tin gửi trước được giữ và có thời điểm trước lúc khách đồng ý; sau khi đồng ý, tin KTV bị từ chối với lý do `technician_replaced`;
- đồng ý và SM rút phương án cùng lúc: đồng ý xếp hàng trước thì thắng, lệnh rút nhận 409 `SUPPORT_CASE_VERSION_CHANGED`; rút xếp hàng trước thì thắng, lệnh đồng ý nhận 409 `SUPPORT_ACTION_UNAVAILABLE` và đơn, thợ giữ nguyên.

## 2. D02 · Admin trả kết quả về cùng ca, SM chốt

**Hiện trạng.** SM chuyển Admin bằng `resolve` với `resolutionCode = escalate_admin`. Ca giữ `in_review` và chủ ca. Admin chỉ xem.

**Lệnh mới.** `POST /support/cases/:id/admin-response`
- **Actor:** `ADMIN` có quyền mới `support:admin_respond`.
- **Body:**
  - `commandId`, `expectedVersion`;
  - `conclusion: SUPPORT_MANAGER_PLAN | REJECT_REQUEST | NEED_MORE_INFO`;
  - `note` 10–2000, nội bộ, chỉ SM/Admin đọc.
- **Điều kiện:** ca `in_review`, `resolutionCode = escalate_admin`, chưa có phản hồi cho lượt chuyển này. Lượt chuyển xác định bằng audit escalation mới nhất.
- **Hiệu lực:**
  - Ghi một dòng `support_case_admin_responses` (`id`, `case_id`, `escalation_audit_id` UNIQUE, `admin_id`, `conclusion`, `note`, `command_id` UNIQUE, `created_at`).
  - Ca: `resolutionCode` → `admin_responded`, `workflowVersion + 1`.
  - **Chủ ca, trạng thái, đơn, pause, tiền không đổi.**
  - Sau commit, báo SM chủ ca.
- **Receipt:** `receipt.kind = ADMIN_RESPONDED`, `responseId`.
- **Đọc:**
  - Workbench: `adminResponse: { conclusion, note, respondedAt, adminName } | null` và `nextAction = ADMIN_RESPONDED`.
  - Khách/KTV chỉ thấy `fixhome` / `BEING_HANDLED`.
- **SM chốt:**
  - Đóng ca bằng lệnh đóng đúng loại ca, theo đúng luật hiện hành. `admin-response` không tự đóng.
  - SM có thể chuyển Admin lần nữa: lượt mới, phản hồi mới.
- **Migration** `1798500000000-SupportCaseAdminResponses`: bảng mới và cấp quyền `support:admin_respond` cho vai `ADMIN` trong bảng RBAC.

> **ĐÃ CHỐT (18/12/2026):** quyền mới `support:admin_respond`, chỉ vai `admin`. Đã code:
> - Migration idempotent (`ON CONFLICT DO NOTHING` cho quyền và gán vai); `down` gỡ đúng quyền đó và từ chối khi đã có trả lời. Seed RBAC cũng có quyền mới.
> - Bảng có thêm `command_fingerprint` để phát hiện `commandId` dùng lại (409 `SUPPORT_COMMAND_REUSED`). Gửi lại cùng `commandId` và nội dung: trả receipt cũ, `meta.replayed = true`.
> - Route chặn hai lớp: `RolesGuard` (chỉ `admin`, SM gọi là 403) và `PermissionGuard` (`support:admin_respond`, thiếu quyền là 403); service kiểm lại.
> - Lỗi: version cũ 409 `SUPPORT_CASE_VERSION_CHANGED`; ca không ở `in_review` + `escalate_admin`, hoặc lượt chuyển đã có trả lời: 409 `SUPPORT_ACTION_UNAVAILABLE`.
> - Response: `{ data: { receipt }, meta: { replayed } }` (Admin không đọc workbench SM).
> - Ca `admin_responded` còn mở: danh sách SM thấy `resolutionExecutionKind = NOT_RECORDED`, `needsManualAction = true`, `nextActor = service_manager`. Ghi chú SM cho Admin vẫn ẩn với khách/KTV.
> - Workbench: `nextAction = ADMIN_RESPONDED` chỉ với SM chủ ca, kèm `canEscalate = true`.

## 3. D01 · Tạm dừng an toàn (safety pause)

**Lệnh.** `POST /support/cases/:id/safety-pause` và `POST /support/cases/:id/safety-pause/release`
- **Actor:** SM chủ ca, `support:resolve` + `support:read_all`.
- **Body:**
  - pause: `commandId`, `expectedVersion`, `reason` 10–500 (nội bộ);
  - release: `commandId`, `expectedVersion`, `reason`.
- **Điều kiện pause:**
  - ca mở và có `serviceOrderId`;
  - đơn chưa `completed` hay `cancelled` và chưa hoàn tất;
  - chưa có pause đang hiệu lực cho đơn.
  - Không thỏa: `SUPPORT_ACTION_UNAVAILABLE`, không ghi "đã tạm dừng".
- **Transaction:**
  - Khóa ServiceOrder rồi SupportCase, cùng thứ tự với đường hoàn tất.
  - Ghi `support_case_safety_pauses`: `id`, `case_id`, `service_order_id`, `reason`, `paused_by`, `paused_at`, `pause_command_id` UNIQUE, `released_by`, `released_at`, `release_reason`, `release_command_id` UNIQUE NULL. Chỉ mục duy nhất một phần: một pause đang hiệu lực mỗi đơn.
  - Ca `workflowVersion + 1`, audit.
- **Chặn hoàn tất:**
  - Helper riêng `isSafetyPaused(manager, orderId)`, gọi **dưới khóa đơn** tại cổng hoàn tất thực và trong sweep/retry hoàn tất của `service-orders.service.ts`.
  - Không gộp vào `isCompletionHeld` hay helper tài chính.
  - Hoàn tất thắng trước thì pause trả `SUPPORT_ACTION_UNAVAILABLE`. Pause thắng trước thì hoàn tất bị giữ.
- **Không làm:**
  - Không hủy đơn, không đổi thợ, không đặt lại.
  - Không đổi trạng thái thanh toán, không giữ tiền, không phạt.
  - Không tự tiếp tục khi hết giờ.
- **Các cổng hoàn tất đã gắn `isSafetyPaused` (đã code):** `finalizeIfSatisfied`, `complete`, `retryCompletion` và sweep đơn đã trả tiền (cả câu SQL lẫn kiểm lại dưới khóa) trong `service-orders.service.ts`; ba đường của `finance.service.ts`: online (`markInvoicePaidOnline`), tiền mặt (`applyConfirmedCash`), 0đ (`confirmNoChargeInvoice`). Ở ba đường finance, tiền vẫn được ghi nhận như bình thường, chỉ bước chuyển `completed` bị giữ (giống `isCompletionHeld`); sau khi release, sweep hoặc lệnh retry của SM hoàn tất đơn.
- **PostgreSQL cô lập** (`test/sm-r2.e2e-spec.ts`): pause và hoàn tất theo cả hai thứ tự ở ba đường online, tiền mặt, 0đ; replay pause đồng thời; đơn đã kết thúc trả UNAVAILABLE.
- **Gỡ pause không tự hoàn tất đơn.**
- **Đóng ca không tự gỡ pause.** Đóng ca khi còn pause trả `SUPPORT_ACTION_UNAVAILABLE`; SM phải release trước. Áp dụng ở `resolve` (trừ `escalate_admin`, vì ca vẫn mở), `resolve-interruption` và `close-rebook`.
- **Lưu thêm** `pause_fingerprint`, `release_fingerprint` để phát hiện `commandId` dùng lại (409 `SUPPORT_COMMAND_REUSED`).
- **Receipt:** `kind = SAFETY_PAUSED | SAFETY_RELEASED`, `pauseId`. Khác hẳn receipt báo cáo của KTV và receipt dừng việc thật.
- **Đọc:** workbench `safetyPause: { id, pausedAt, reason, pausedByName } | null`, `canSafetyPause`, `canReleaseSafetyPause`. Khách/KTV không thấy trường này.
- **Migration:** `1798400000000-SupportCaseSafetyPauses`.
- **Test PG cô lập:** cả hai thứ tự pause và hoàn tất; replay; đơn đã kết thúc; hồi quy hoàn tất 0đ, tiền mặt, online.

## 4. C05 · Ghi kết quả liên hệ và hẹn gọi lại

**Nút Gọi.** Chỉ mở dialer, không ghi gì.

**Lệnh.** `POST /support/cases/:id/contact-attempts`
- **Actor:** SM chủ ca.
- **Body:**
  - `commandId`;
  - `party: customer | technician`; `technician` chỉ khi ca có `technicianId`;
  - `outcome: REACHED | NO_ANSWER | BUSY | WRONG_NUMBER | CALLBACK_REQUESTED`;
  - `callbackAt`: bắt buộc khi và chỉ khi `CALLBACK_REQUESTED`; trong tương lai, tối đa 14 ngày;
  - `note?` ≤ 500, nội bộ.
- **Không dùng `expectedVersion`.** Lệnh chỉ thêm dòng, chống trùng bằng `commandId`, và không tăng `workflowVersion` của ca, nên không đẩy người khác vào 409.
- **Hiệu lực:** ghi `support_case_contact_attempts` (`id`, `case_id`, `party`, `outcome`, `callback_at`, `note`, `recorded_by`, `recorded_at` theo giờ server, `command_id` UNIQUE) và audit. Không đổi đơn, ca, phân công.
- **Receipt:** `kind = CONTACT_RECORDED`, `attemptId`, `recordedAt`; `case` là workbench. Gửi lại cùng `commandId` cùng nội dung: receipt cũ, `meta.replayed: true`; khác nội dung: 409 `SUPPORT_COMMAND_REUSED`. Lưu thêm cột `command_fingerprint` để so nội dung.
- **Lỗi:** không phải chủ ca 409 `SUPPORT_CASE_NOT_OWNER`; ca đã đóng hoặc `technician` khi ca không có KTV 409 `SUPPORT_ACTION_UNAVAILABLE`; `callbackAt` sai luật 422 `VALIDATION_FAILED`.
- **Đọc:** workbench `contactAttempts` (20 dòng mới nhất: `{ id, party, outcome, callbackAt, note, recordedBy, recordedAt }`), `nextCallbackAt`, `callbackOverdue` (chỉ là cờ nhắc). Không tự gọi, không tự hủy. Khách/KTV không thấy.
  - `nextCallbackAt`: với mỗi bên, cuộc gọi mới nhất quyết định (một cuộc gọi sau, bất kỳ kết quả nào, thay cho lời hẹn trước của cùng bên); lấy giờ sớm nhất giữa hai bên. Ca đã đóng thì null.
  - `callbackOverdue` = `nextCallbackAt` đã qua.
- **Migration:** `1798200000000-SupportCaseContactAttempts`.

## 5. C06 · Ca tiếp nối có `parentCaseId`

**Lệnh.** `POST /support/cases/mine/:id/follow-up`
- **Actor:** khách hoặc KTV là bên của ca gốc (cùng reader `mine`), `order:read_related`.
- **Body:** `commandId`, `caseType` (theo `allowedCaseTypes` của vai và trạng thái đơn hiện tại), `reason` 10–2000, `description?`.
- **Điều kiện:** ca gốc đã đóng (`resolved`/`rejected`), không phải `technician_delay`.
- **Ca mới:**
  - `open`, chưa ai nhận;
  - cùng `bookingId`/`serviceOrderId` với ca gốc;
  - `customerId` từ booking;
  - `technicianId` = actor nếu actor là KTV, ngược lại lấy `technicianId` của ca gốc;
  - `createdByUserId` = actor;
  - `parent_case_id` = ca gốc;
  - `request_id` = `commandId`, nên dùng lại chỉ mục duy nhất sẵn có để chống trùng.
- **Mỗi actor tối đa 1 ca tiếp nối đang mở (`open`/`in_review`) cho mỗi ca gốc.** Gửi thêm khi đã có thì trả ca đó với `reused: true`, không tạo thêm.
- KTV đã bị thay vẫn mở được (vẫn là bên của ca gốc), nhưng chỉ với loại ca hợp lệ cho vai KTV theo trạng thái đơn hiện tại (`allowedCaseTypes`). Không giới hạn thời gian sau khi ca gốc đóng ở lát này.
- **Ca gốc không đổi:** không mở lại; không chép chat, ảnh, ghi chú; không sửa đơn, booking, hold.
- **Chat:** chỉ mở trên ca mới.
- **Receipt:** 201, `data` = `MySupportCaseDto` của ca mới (hoặc ca tiếp nối đang mở), có `parentCaseId` và `reused`; `meta.replayed`.
  - Gửi lại cùng `commandId` cùng nội dung (`caseType`, `reason`, `description`, ca gốc): trả ca đã tạo, `meta.replayed: true`. Khác nội dung: 409 `SUPPORT_COMMAND_REUSED`.
  - `commandId` khác khi đã có ca tiếp nối đang mở: trả ca đó, `reused: true`, không tạo thêm (chỉ mục duy nhất một phần `uq_support_cases_open_follow_up` chặn cả khi gửi đồng thời).
- **Lỗi:** ca gốc không thấy được (không phải bên của ca, `technician_delay`): 404. Ca gốc chưa đóng hoặc vai không còn loại ca nào: 409 `SUPPORT_ACTION_UNAVAILABLE`. `caseType` không thuộc loại hợp lệ: 400. `technician_replacement` vẫn cần KTV đã check-in hợp lệ như khi mở ca thường.
- Ca mới là ca thường: báo quản lý như ca mới, `respondBy` theo trạng thái đơn, không tính vào giới hạn 3 ca mở mỗi đơn của lệnh mở ca thường.
- **Capability `canFollowUp`** (boolean, luôn có) trên `MySupportCaseDto`. Tính bằng đúng hàm điều kiện server dùng khi nhận lệnh, cho người đang đọc:
  - ca gốc đã đóng (`resolved`/`rejected`);
  - không phải `technician_delay`;
  - người đọc là bên của ca (khách của ca, hoặc KTV của ca);
  - `allowedCaseTypes` của vai người đọc theo trạng thái đơn hiện tại không rỗng;
  - người đọc chưa có ca tiếp nối `open`/`in_review` cho ca gốc này.
  - Web/Mobile: không có cờ hoặc cờ false thì không hiện nút. Khi đã có ca tiếp nối đang mở, cờ false; client mở ca đó qua danh sách `mine` (ca mới có `parentCaseId`).
- **Đọc:**
  - `MySupportCaseDto` và DTO SM thêm `parentCaseId`.
  - Detail SM (`GET /support/cases/:id`) thêm `followUpCaseIds` (cũ trước, chỉ ca gốc đã đóng mới có; phản hồi của các lệnh ghi không mang trường này).
  - Hàng đợi hiện ca mới như ca thường.
- **Migration** `1798300000000-SupportCaseParent`: cột `support_cases.parent_case_id` uuid NULL REFERENCES support_cases(id), kèm chỉ mục.

Đã chốt 18/12: không giới hạn thời gian; KTV đã bị thay được mở với loại ca hợp lệ cho vai.

## 6. Thứ tự đề xuất

B01/B03 → C05 → C06 → D01. D02 cuối cùng, chỉ khi người dùng chốt quyền.

Mỗi lát một commit riêng trên `hoang_sm_r2` (PR chung), có migration, dev-release, bước `ci.yml` và test. Lát chưa duyệt giữ BLOCKED, không lộ nút.

## A01 (V3 21/12/2026) — bảng vai trò → thao tác → version → mã kết quả

Hai loại version, không dùng lẫn: `workflowVersion` của ca cho lệnh SM; `rebookProposal.version` cho quyết định của khách. `0` là version hợp lệ. Mọi lệnh có `commandId` (UUIDv4): gửi lại cùng lệnh trả cùng biên nhận (`meta.replayed=true`), cùng `commandId` khác nội dung → `SUPPORT_COMMAND_REUSED`. Mọi lệnh bị từ chối không ghi gì (không đổi đơn, ca, phương án, audit, thông báo). Client nhận 409 thì đọc lại, không tự gửi lại.

| Vai | Thao tác (route `/api/v1/support/cases/...`) | Capability đọc ở | Version gửi | Từ chối |
|---|---|---|---|---|
| SM (`support:resolve` + `support:read_all`) | `POST from-order` | — | không (requestId) | 409 ca/đơn không đủ điều kiện; dùng lại ca mở, không tự nhận |
| SM | `POST :id/review`, `:id/hold`, `:id/resolve` | workbench `canResolve`, `canCloseAfterAdmin` | `workflowVersion` | 409 hồ sơ đổi / không phụ trách / đơn đã kết thúc / đang khóa (NOWAIT) |
| SM chủ ca | `POST :id/rebook-proposals` | workbench `canProposeRebook` | `workflowVersion` | `SUPPORT_CASE_VERSION_CHANGED`, `SUPPORT_CASE_NOT_OWNER`, `SUPPORT_ACTION_UNAVAILABLE` |
| SM chủ ca | `POST :id/rebook-proposals/:pid/withdraw` | `canWithdrawProposal` | `workflowVersion` | như trên; phương án không còn `PENDING` → `SUPPORT_ACTION_UNAVAILABLE` |
| SM chủ ca | `POST :id/close-rebook` `{outcome}` | `canCloseRebook` | `workflowVersion` | `REBOOKED` cần đơn mới; `NOT_REBOOKED` chỉ `DECLINED` không có đơn; còn `PENDING`, tạm dừng an toàn → `SUPPORT_ACTION_UNAVAILABLE` |
| SM chủ ca | `POST :id/safety-pause`, `.../release` | workbench `safetyPause` | `workflowVersion` | 409 theo mã trên |
| Admin (`support:admin_respond`) | `POST :id/admin-response` | workbench `adminResponse` | `workflowVersion` | 409; Admin không chốt ca, không có lệnh SM |
| Khách | `POST mine/:id/rebook-proposals/:pid/accept` | `rebookProposal.canAccept` (cùng policy với lệnh) | `proposal.version` | 404 ca của người khác; `SUPPORT_CASE_VERSION_CHANGED`; `SUPPORT_ACTION_UNAVAILABLE` (đã quyết, đã rút, tạm dừng, KTV đổi, SM đổi) |
| Khách | `POST mine/:id/rebook-proposals/:pid/decline` `{note?}` | `rebookProposal.canDecline` (độc lập) | `proposal.version` | như accept, trừ điều kiện tạm dừng/KTV |
| Khách, KTV | `POST mine/:id/follow-up` | `canFollowUp` | không (commandId) | 409 khi ca chưa đóng hoặc đã có ca tiếp nối mở |
| Khách, KTV | `GET mine`, `GET mine/:id`, chat `mine/:id/chat/...` | `nextStep`, `waitingOn`, chat `readOnlyReason` | — | 404 khi không phải ca của mình |

Test hồi quy: `rebook-proposal.spec.ts` (khối "A01 contract freeze"), `mine-accept-capability.spec.ts`, `rebook-consent-reads.spec.ts`, `support-cases-manager.spec.ts`.
