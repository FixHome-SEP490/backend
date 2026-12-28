# V4 SM Console — hợp đồng API Backend (21/12/2026)

Bổ sung đọc + một thay đổi tương thích ngược cho Console quản lý dịch vụ (SM). Không thêm quyền, không thêm mutation,
không migration. Mọi đường dẫn tương đối với `/api/v1`. Phản hồi đi qua `TransformInterceptor`: client nhận
`{ success, data, meta?, timestamp }`. Lỗi: `{ success:false, error:{ code, message } }`.

| Mã | Route | Vai | Quyền | Ghi |
|---|---|---|---|---|
| B1 | `GET /support/cases/inbox` | SERVICE_MANAGER | `support:read_all` | Đọc, `Cache-Control: no-store` |
| B1b | `GET /support/cases/work-summary` | SERVICE_MANAGER | `support:read_all` | Đọc, `no-store` |
| B2 | `POST /service-orders/board/phone-lookup` | SERVICE_MANAGER, ADMIN | `order:read_related` | Đọc, HTTP 200, `no-store`, rate class `heavy` |
| B3 | `POST /support/cases/:id/review` | SERVICE_MANAGER | `support:resolve` | Thêm `expectedVersion` tùy chọn |

Admin không dùng được B1/B1b (403), vì đây là hộp việc của SM. Admin vẫn đọc ca qua `GET /support/cases` như cũ.

## B1 · GET /support/cases/inbox

Một hàng cho mỗi cặp (ca, kênh) **đã có ít nhất một tin**. Ca không có tin không xuất hiện; mở từ danh sách Hồ sơ.
Ca `technician_delay` không có kênh chat nên không bao giờ có trong hộp thư. Đọc danh sách **không** đánh dấu đã đọc.

Query (sai giá trị → 400, không tự bỏ lọc):

| Tham số | Kiểu | Mặc định | Ghi |
|---|---|---|---|
| `page` | int ≥ 1 | 1 | |
| `limit` | int 1–50 | 20 | |
| `unreadOnly` | `true`/`false` | false | Chỉ kênh còn tin chưa đọc từ phía bên kia |
| `assignee` | `ALL`/`MINE`/`UNASSIGNED` | ALL | Không phân biệt hoa thường |
| `channel` | `CUSTOMER`/`TECHNICIAN` | (tất cả) | Không phân biệt hoa thường |
| `status` | `open`/`in_review`/`resolved`/`rejected` | (tất cả) | Trạng thái ca |
| `q` | chuỗi ≤ 100 | | Tên khách/thợ (nếu có `user:read_all`, bỏ dấu), mã đơn chính xác (nếu có `order:read_related`), mã ca 8 ký tự (`#ABCD1234`) hoặc id ca đầy đủ. **Không tìm SĐT ở đây.** |

Thứ tự: tin mới nhất giảm dần → id tin giảm dần → caseId → channel (ổn định khi trùng giờ).

```json
{
  "success": true,
  "data": [
    {
      "caseId": "6f1c2a9e-0000-4000-8000-000000000001",
      "channel": "customer",
      "caseStatus": "in_review",
      "assignment": { "isMine": true, "displayName": "Synthetic SM A" },
      "context": { "serviceOrderId": "…", "orderCode": "FH-3012", "bookingId": "…", "orderStatus": "en_route" },
      "counterpart": { "displayName": "Synthetic Khách A", "role": "customer" },
      "lastMessage": { "id": "…", "preview": "Tôi cần đổi kỹ thuật viên…", "createdAt": "2026-12-21T07:02:00.000Z", "senderRole": "customer" },
      "unreadCount": 2
    }
  ],
  "meta": { "page": 1, "limit": 20, "total": 3, "totalPages": 1 }
}
```

- `channel` trả chữ thường (`customer`/`technician`), trùng giá trị của API chat hiện có. Web truyền thẳng vào
  `GET /support/cases/:id/chat/...`.
- `assignment` là `null` khi ca chưa có người phụ trách. `displayName` là `null` nếu SM không có `user:read_all`.
- `context.orderCode`/`orderStatus` là `null` nếu không có `order:read_related`; các id vẫn trả.
- `counterpart.displayName` là `null` nếu không có `user:read_all`.
- `preview` tối đa 120 ký tự, giống projection chat. Không trả số điện thoại, địa chỉ, KYC hay chứng cứ.
- `unreadCount`: tin của phía bên kia (khách hoặc thợ) mới hơn mốc đọc **của chính SM này** trên kênh đó. Tin của
  SM khác không tính.
- Đánh dấu đã đọc vẫn dùng API chat cũ (mốc giờ server). Không thêm `throughMessageId` ở đợt này.
- Làm mới: Web giữ refresh foreground/reconnect sẵn có (khoảng 30 giây khi tab hiện), không thêm event mới.

## B1b · GET /support/cases/work-summary

Mỗi bộ đếm độc lập: `{ "state": "ok", "count": n }`, `{ "state": "unavailable" }` (nguồn lỗi, các bộ khác vẫn trả),
hoặc `{ "state": "hidden" }` (vai không có quyền đọc nguồn đó). Không tự gán, không tự đánh dấu đọc.

| Key | Đếm | Ẩn khi | Nhấp mở |
|---|---|---|---|
| `unreadThreads` | Số **kênh** (không phải số tin) có `unreadCount > 0` trên toàn tập hộp thư | — | `/console/support?tab=inbox` + lọc Chưa đọc |
| `actionableCases` | Số **ca** “Đến lượt bạn” theo vị ngữ chung V4b (mục B1c): cùng điều kiện với `GET /support/cases?actionable=true`, đếm trên toàn tập trước paging. | thiếu `support:resolve` | `/console/support?tab=cases&scope=actionable` |
| `pendingProfileReviews` | Hồ sơ ở bước `profile_review` của đúng hàng chờ trang Duyệt hồ sơ. `unavailable` nếu danh sách nguồn chạm trần 200 (không còn chính xác); khi đó **không** trộn mục của nguồn này vào `items`. | — | `/console/admin/profile-reviews` |
| `pendingReturns` | Yêu cầu `REQUESTED` của đợt nghỉ đang hiệu lực (`EXITED`, `current_episode_id` khớp). Không tính `NEEDS_INFO`, đã quyết, đợt cũ. | thiếu `technician_cooperation:read` | `/console/directory/technicians?tab=cooperation` |

```json
{
  "success": true,
  "data": {
    "counters": {
      "unreadThreads": { "state": "ok", "count": 3 },
      "actionableCases": { "state": "ok", "count": 2 },
      "pendingProfileReviews": { "state": "ok", "count": 1 },
      "pendingReturns": { "state": "hidden" }
    },
    "items": [
      { "kind": "SUPPORT_CASE", "refs": { "caseId": "…", "serviceOrderId": "…" }, "label": "Hỗ trợ · FH-3012",
        "reason": "Chưa có người phụ trách", "dueAt": "2026-12-21T09:00:00.000Z", "updatedAt": "2026-12-21T07:00:00.000Z" },
      { "kind": "PROFILE_REVIEW", "refs": { "technicianId": "…" }, "label": "Duyệt hồ sơ · Synthetic KTV",
        "reason": "Hồ sơ chờ duyệt", "dueAt": null, "updatedAt": "2026-12-20T03:00:00.000Z" },
      { "kind": "RETURN_REQUEST", "refs": { "technicianId": "…", "episodeId": "…", "returnRequestId": "…" },
        "label": "Xin quay lại · Synthetic KTV", "reason": "Kỹ thuật viên xin hợp tác lại", "dueAt": null, "updatedAt": "…" }
    ],
    "generatedAt": "2026-12-21T07:05:00.000Z"
  }
}
```

- `items` tối đa 12, chỉ từ các nguồn không bị `hidden`/`unavailable`. Thứ tự: quá hạn → hạn gần → chờ lâu nhất
  (`updatedAt` tăng dần) → id. `dueAt` của ca: giờ gọi lại còn hiệu lực của chính SM nếu có, nếu không là `respondBy`.
- `reason` của ca: xem bảng B1c. Số đếm và 12 mục của ca lấy trong **một** câu lệnh (cùng snapshot).
- `label` dùng mã đơn nếu có `order:read_related`, nếu không thì mã ca `#XXXXXXXX`.
- KPI Tổng quan cũ giữ nguyên, không lấy từ endpoint này.

## B1c · “Đến lượt bạn” (V4b) · vị ngữ chung và `GET /support/cases?actionable=true`

Một vị ngữ duy nhất (`src/modules/support-cases/support-case-actionable.ts`) cho số đếm `actionableCases`, các mục ca trong
`items` và bộ lọc danh sách. Chỉ đọc, không migration, không quyền mới.

**Phạm vi:** ca `open` chưa ai nhận, hoặc ca `open`/`in_review` do chính SM (actor lấy từ phiên) phụ trách. Không bao giờ có ca
kết thúc hay ca của SM khác. Trong phạm vi, ca được đếm theo thứ tự ưu tiên:

| Thứ tự | Điều kiện | `reason` | Đếm |
|---|---|---|---|
| 1 | Chưa ai nhận (`open`) | Chưa có người phụ trách | Có |
| 2 | Gọi lại đến hạn: lấy cuộc gọi **mới nhất của từng bên** (`recorded_at` giảm dần, `id` phá hòa); bên nào có `CALLBACK_REQUESTED` do **chính SM này** ghi và `callback_at ≤ now` | Đến hạn gọi lại | Có (chỉ là lý do gọi, không cấp quyền đóng ca) |
| 3 | Đang chờ Admin (`resolutionCode = escalate_admin`) | — | Không |
| 4 | Được giao nhưng còn `open` | Được giao cho bạn, chưa bắt đầu xử lý | Có |
| 5 | Admin đã trả lời (`admin_responded`) | Quản trị viên đã trả lời, chờ bạn chốt | Có |
| 6 | Phương án hiệu lực (mới nhất theo `proposed_at`, như workbench) `PENDING` — chờ khách quyết định | — | Không |
| 7 | `ACCEPTED` **và** `rebook_service_order_id` trỏ tới đơn có thật **và** đơn của ca không bị tạm dừng an toàn | Đã có đơn mới, xác nhận và đóng hồ sơ | Có |
| 8 | `ACCEPTED` khác (khách chưa chọn lịch / chờ thợ nhận / đang tạm dừng) | — | Không |
| 9 | `DECLINED` | Khách chưa đồng ý phương án, liên hệ lại khách | Có |
| 10 | Còn lại (không phương án, hoặc phương án mới nhất `INVALIDATED`) | Bạn đang phụ trách | Có |

Gọi lại sau một cuộc gọi mới hơn cùng bên (bất kỳ kết quả) thì hết hiệu lực. Gọi lại tương lai hoặc do SM khác ghi không làm
ca được đếm. Không suy hạn gọi lại từ `respondBy`.

**`GET /support/cases?actionable=true`** (route cũ, thêm tham số):
- Parse boolean chặt: `true`/`1` → bật; `false`/`0` hoặc vắng → **hành vi cũ**, không echo; giá trị khác (kể cả rỗng) → 400.
- Chỉ SM có `support:read_all` **và** `support:resolve`; Admin hoặc SM thiếu `support:resolve` → 403 (không âm thầm trả toàn bộ).
- Kết hợp AND với các bộ lọc cũ; lọc trước paging nên `meta.total` = số đếm `actionableCases` (cùng thời điểm).
- Khi đã áp: `meta.appliedScope: "actionable"`. Web chỉ hiển thị dưới nhãn “Đến lượt bạn” khi thấy echo này.

```json
{ "success": true, "data": [ … ], "meta": { "page": 1, "limit": 20, "total": 7, "totalPages": 1, "appliedScope": "actionable" } }
```

## B2 · POST /service-orders/board/phone-lookup

Tìm chính xác theo số điện thoại trên board nhân viên. Đặt ở body nên số không nằm trong URL hay access log.
`GET /service-orders/board` (tìm theo mã/tên/dịch vụ) **không đổi**; `/service-orders/my` và tra cứu công khai không đổi.

Body:

```json
{ "phone": "+84 90 111 2233", "match": "BOTH", "page": 1, "pageSize": 20,
  "status": "accepted", "statuses": ["accepted", "en_route"], "serviceId": "…",
  "dateField": "scheduledAt", "dateFrom": "2026-12-01", "dateTo": "2026-12-31" }
```

- `phone` bắt buộc, ≤ 32 ký tự. Chấp nhận `0…`, `+84…`, `84…`, có khoảng trắng, chấm, gạch, ngoặc. So **nguyên số** sau
  chuẩn hóa (`0xxxxxxxxx`, 10–11 chữ số), với cả hai dạng lưu `0…` và `84…`. Không tìm theo đoạn hay đuôi số, không coi
  là mã đơn.
- `match`: `CUSTOMER` (khách của booking thuộc chính đơn), `CURRENT_TECHNICIAN` (thợ có phân công `is_active` hiện tại;
  thợ đã rời đơn không khớp), `BOTH` (mặc định).
- Các bộ lọc còn lại giống hệt `GET /service-orders/board` (lọc ngày theo lịch ICT). `search` bị từ chối (400).
- Số sai: **400** `"Số điện thoại không hợp lệ. Nhập đủ một số điện thoại."`, không lặp lại số đã nhập.
- Chuẩn hóa dùng chung với L07 contact-lookup (`canonicalLookupPhone`, từ 24/12/2026): nhận thêm `+84 0…` và `84 0…`
  (số 0 trung kế viết sau mã nước bị bỏ, kể cả số bàn `8402838123456`). Số 0 đó chỉ bị bỏ khi đi sau `+84`/`84`;
  `00…` đứng một mình (ví dụ `0090…`, `00 65…`) vẫn **400**.

```json
{
  "success": true,
  "data": [
    { "id": "…", "code": "FH-3012", "customerName": "Synthetic Khách A", "currentTechnicianName": "Synthetic KTV Minh",
      "status": "en_route", "scheduledAt": "2026-12-21T02:00:00.000Z", "matchedRoles": ["CUSTOMER"], "maskedPhone": "090•••2233" }
  ],
  "meta": { "total": 2, "page": 1, "pageSize": 20 }
}
```

- Một hàng mỗi đơn (EXISTS, đếm trước phân trang). Sắp `createdAt` giảm dần, `id` giảm dần, giống board.
- `maskedPhone` là số đã tìm, che giữa. Không trả số đầy đủ, địa chỉ hay hồ sơ.
- Web: không lưu số vào URL/query/history/telemetry. Rỗng (`total: 0`) khác lỗi (400/403).

## B3 · POST /support/cases/:id/review (Nhận phụ trách)

Body **tùy chọn** (client cũ gửi rỗng vẫn chạy như trước):

```json
{ "expectedVersion": 0 }
```

- `expectedVersion` là `workflowVersion` lần đọc gần nhất (số nguyên ≥ 0, **0 hợp lệ**). Web mới luôn gửi.
- Server cập nhật trong **một** câu lệnh: `status = open` AND (chưa ai nhận OR chính mình) AND, nếu có,
  `workflow_version = expectedVersion` → `in_review`, gán SM, `workflowVersion + 1`. Hai SM cùng nhận: đúng một thành công.
- Thua hoặc lệch phiên bản: **409** `"Hồ sơ vừa thay đổi. Kiểm tra trạng thái mới trước khi thao tác lại."`
  (khi không gửi version: giữ thông điệp cũ). Không tồn tại: 404. Sai kiểu/âm: 400. Không phải SM: 403.
- Web: khi 409 giữ nháp, tải lại case/workbench, **không** tự gửi lại.
- Không đổi thợ, không đổi đơn.

## V5 · Đánh dấu đã đọc, và Admin trả lời

**Đã đọc theo tin cuối thực sự đã thấy.** `POST /support/cases/:id/chat/:channel/read` và `POST /support/cases/mine/:id/chat/read` nhận body tùy chọn `{ "throughMessageId": "<uuid>" }`.
- Có `throughMessageId`: mốc đọc chỉ tiến tới giờ của tin đó, không tới giờ máy chủ. Tin đến sau đó hoặc chưa được hiển thị vẫn là chưa đọc. Tin phải thuộc đúng hồ sơ và đúng kênh, nếu không là 404 như hồ sơ không tồn tại. Mốc chỉ tăng, không lùi.
- Không có body (app cũ): đọc cả kênh tới thời điểm hiện tại như trước.
- Gửi tin không còn tự đánh dấu đã đọc tin của bên kia. Tin của chính mình không bao giờ tính là chưa đọc, nên số chưa đọc của người gửi không đổi.

**Admin trả lời chưa chắc đủ điều kiện chốt.** `work-summary` và `GET /support/cases?actionable=true` chỉ dùng lý do "Quản trị viên đã trả lời, chờ bạn chốt" (`ADMIN_RESPONDED`) khi hồ sơ đóng được theo đúng điều kiện của `canCloseAfterAdmin`: không giữ hoàn tất, có lý do hoặc lệnh gián đoạn, không có phương án đang chờ hoặc đã đồng ý chưa có đơn, không có tạm dừng an toàn. Các trường hợp còn lại dùng lý do "Quản trị viên đã trả lời, xem kết quả" (`ADMIN_RESULT`): vẫn là việc của SM nhưng giao diện chỉ hiện "Xem kết quả", không hiện Chốt.

## V6 · Con trỏ đã đọc (thời gian, id) và số đếm duyệt hồ sơ

**CHAT-01, con trỏ đã đọc.** `support_case_chat_reads` thêm cột `last_read_message_id uuid NULL` (migration `1798900000000-SupportChatReadMessageId`, dev-release `support-chat-read-message-dev-release.ts`, bước ci.yml trước KYC).
- Con trỏ là cặp `(last_read_at, last_read_message_id)`, đúng thứ tự liệt kê tin `(created_at, id)`. Tin chưa đọc là tin của bên kia xếp sau con trỏ. Chat (`unreadCount`), hộp thư (`unreadOnly`, số chưa đọc) và danh sách ca (`unreadMessageCount`) dùng chung một vị ngữ (`chat/read-cursor.ts`).
- `throughMessageId`: con trỏ đặt từ chính dòng tin trong SQL (giữ micro giây). Hai tin cùng thời điểm: đọc tới tin đầu thì tin kia vẫn chưa đọc.
- Không gửi body (app cũ): con trỏ = giờ máy chủ, `last_read_message_id = NULL` = mọi tin tới thời điểm đó. Dòng cũ có NULL giữ nguyên nghĩa.
- Con trỏ chỉ tiến, so theo cặp. Phản hồi `POST …/read` và sự kiện `support-chat:read` thêm `lastReadMessageId` (có thể null).

**WEB-02, hàng đợi duyệt hồ sơ.**
- `GET /admin/technician-profile-reviews` không đổi khi không có tham số (200 dòng đầu). Thêm `?stage=<stage>` (giá trị như trường `stage` của mỗi dòng): đọc qua toàn hàng đợi theo trang và trả tối đa 200 dòng của đúng stage đó.
- Mới `GET /admin/technician-profile-reviews/summary` → `{ state: 'ok', total, stages: { profile_review: n, visit_required: n, … } }` đếm toàn hàng đợi theo cùng stage mà thẻ và bộ lọc web dùng; hàng đợi quá 5.000 hồ sơ → `{ state: 'unavailable' }` (không trả số thấp giả).
- `work-summary.counters.pendingProfileReviews` = số `stage = profile_review` trên toàn hàng đợi (không còn bị cắt ở 200); quá giới hạn quét → `unavailable` và không đưa mục duyệt hồ sơ vào 12 việc.



- Unit: `src/modules/support-cases/sm-console-v4.spec.ts`, `src/modules/service-orders/order-phone-lookup.spec.ts`.
- Native PG (CI, cờ `SM_CONSOLE_V4_ISOLATED_PG=1`): `test/sm-console-v4.e2e-spec.ts` — hàng hộp thư/phân trang khi trùng giờ,
  unread và tổng hợp, tìm SĐT 0/+84/84 và thợ đã rời đơn, hai SM nhận cùng ca với version 0, version cũ → 409; V4b: số đếm,
  12 mục và `actionable=true` khớp từng ca (chờ khách/lịch/thợ/Admin không đếm, gọi lại mới nhất từng bên, đơn mới thật).
- V4/V5 không có migration. V6 có một migration thêm cột nullable (CHAT-01), kèm dev-release và bước ci.yml.
- PG V6 (CI): hai tin cùng micro giây, con trỏ không lùi, app cũ đọc cả thời điểm (`test/sm-console-v4.e2e-spec.ts`).

## L07 · Danh bạ SM và hàng chờ ghép thợ (SM UAT closure 23/12, cập nhật 24/12/2026)

Không migration, không quyền mới. Theo DECISIONS_R4 B2/B3/B5–B7, F4, F5.

| Mã | Route | Vai | Quyền | Ghi |
|---|---|---|---|---|
| L07(a) | `GET /service-manager/customers/:id`, `GET /service-manager/technicians/:id`, `GET /service-manager/technicians/:id/schedule` | SERVICE_MANAGER, ADMIN | `user:read_all` (+ quyền của từng mục) | Thêm trường, không bỏ trường nào |
| L07(b) | `POST /service-manager/customers/contact-lookup`, `POST /service-manager/technicians/contact-lookup` | SERVICE_MANAGER, ADMIN | `user:read_all` | HTTP 200, `no-store`, rate class `heavy`, RiskLimit `contact-lookup` 30 lần / 10 phút mỗi người |
| L07(c) | `GET /service-manager/matching/queue/counts` | SERVICE_MANAGER, ADMIN | `booking:read_all` | `no-store`, rate class `heavy` |

**L07(a) · ngữ cảnh của yêu cầu hỗ trợ và phiếu bảo hành.** Mỗi phần tử `supportCases[]`, `warrantyClaims[]` (chi tiết
khách, chi tiết thợ) và `warrantyVisits[]` (lịch thợ) thêm `context`. Yêu cầu hỗ trợ thêm `reasonCode`, `resolutionCode`.
`code` vẫn `null` (hai bảng không có cột mã): web hiện tiền tố id, không tự đặt mã. Lý do viết tay (`reason`) không bao giờ được đọc.

```json
{ "id": "…", "code": null, "status": "open", "type": "quality", "createdAt": "…", "reasonCode": null, "resolutionCode": null,
  "context": { "kind": "order", "orderMissing": false, "bookingMissing": false,
    "order": { "id": "…", "code": "FH-3012", "status": "cancelled", "serviceName": "Vệ sinh điều hòa", "createdAt": "…" },
    "booking": { "id": "…", "status": "closed", "serviceName": "Vệ sinh điều hòa", "createdAt": "…" } } }
```

- `kind`:
  - `order`: ca có `service_order_id`.
  - `booking`: chỉ có `booking_id`.
  - `general`: cả hai đều null.
  - `restricted`: có cha nhưng người xem không có quyền đọc (`order:read_related` cho đơn, `booking:read_all` cho booking, lấy giao của hai lần kiểm quyền). Khi đó `order`, `booking` là null và không nêu gì về cha.
- Với `kind: order`, `booking` chỉ có khi người xem cũng có `booking:read_all`; không kéo booking khác của cùng lượt.
- Phiếu bảo hành luôn thuộc một đơn (`warranty_claims.service_order_id` NOT NULL), nên `kind` là `order` hoặc `restricted`.
- `orderMissing` / `bookingMissing = true`: tham chiếu còn nhưng dòng đã mất. Khi đó các trường `code`, `status`… là null, không đoán.

**L07(b) · tìm chính xác theo SĐT hoặc email.** Body (`forbidNonWhitelisted`):
`{ "phone": "+84 90 111 2233" }` hoặc `{ "email": "An@Example.com" }`, kèm `page` (≤ 1000) và `pageSize` (≤ 50, mặc định 20).

- Phải có đúng một trong hai, ngược lại 400. Trường gửi chuỗi rỗng hoặc toàn khoảng trắng được coi như không gửi.
- `phone`: ≤ 32 ký tự, mọi cách viết của một số Việt Nam đầy đủ (`0…`, `+84…`, `84…`, cả `+84 0…`, có khoảng trắng, chấm, gạch). Chuẩn hóa này dùng chung với B2, nên B2 giờ cũng nhận `+84 0…`. So nguyên giá trị cột `users.phone_number` (có index) với cả ba dạng lưu `0…`, `+84…`, `84…`. Một đoạn số → 400.
- `email`: ≤ 254 ký tự, được trim và đổi chữ thường, so bằng (email luôn lưu chữ thường).
- Chỉ tìm đúng vai của route: số của khách không ra thợ, và ngược lại.
- Phản hồi giống hệt một trang của `GET /service-manager/customers|technicians`: hàng đã che, đếm trước phân trang. `meta` thêm `match: "phone" | "email"`.

```json
{ "success": true, "data": [{ "id": "…", "code": "KH-1A2B3C4D", "fullName": "…", "maskedPhone": "090••••233", "maskedEmail": "a***@example.com" }],
  "meta": { "page": 1, "pageSize": 20, "total": 1, "totalPages": 1, "match": "phone" } }
```

- Mỗi lần tra đã chạm DB đều ghi audit nghiêm ngặt `SM_DIRECTORY_CONTACT_LOOKUP` trong transaction riêng, trước khi trả:
  - `after = { method, targetRole, resultCount, matchedIds }` (id của trang trả về);
  - không lưu chuỗi đã tìm.
- Không ghi được audit → **503**, không trả hàng nào.
- Quyền được kiểm lại sau khi ghi audit; bị thu giữa chừng → 403, không trả hàng (audit vẫn còn).
- Lỗi: 400 (dữ liệu sai), 403, 429 (RiskLimit, cửa sổ > 1 phút nên không tính vào khóa bảo mật tạm), 503.
- `GET …?search=` vẫn khớp một phần SĐT (B7) cho tới khi web chuyển sang POST. Phần khớp một phần bị gỡ trong cùng bản phát hành BE + web. Web không đưa SĐT/email vào URL.

**D4 · xem đầy đủ một liên hệ (24/12/2026).** `POST /service-manager/customers/:id/contact-reveal` và
`POST /service-manager/technicians/:id/contact-reveal`. Chỉ SERVICE_MANAGER. Migration `1799200000008-ContactRevealPermissions`.

- Quyền, mặc định tắt, Admin bật cho từng tài khoản SM: `user:reveal_customer_contact` (khách), `user:reveal_technician_contact` (thợ). Tài khoản còn phải có `user:read_all`. Quyền đọc mới trong transaction nên vừa thu hồi là hết hiệu lực.
- Body: `{ "requestId": "<uuid>", "field": "phone" | "email", "reason": "10–300 ký tự" }`. Mỗi lần một trường của một người, không có bản hàng loạt.
- 200 `{ "data": { "field": "phone", "value": "0901112233", "revealedAt": "…" } }`, `Cache-Control: no-store`. `value: null` khi tài khoản chưa có trường đó.
- Audit nghiêm ngặt `SM_CONTACT_REVEAL` lưu xong mới trả: ai, xem của ai, trường nào, lý do, `requestId`; không bao giờ có SĐT/email. `requestId` để đối chiếu, không phải khoá chống lặp: gửi lại vẫn trả giá trị và ghi thêm một dòng audit.
- Lỗi: 400 (body sai), 403 (chưa bật quyền), 404 (không có, hoặc không đúng vai của route), 422 `VALIDATION_FAILED` (lý do chứa SĐT hoặc email), 429 (10 lần / 10 phút mỗi người, không tính vào khoá bảo mật tạm), 503 (chưa ghi được audit, không kèm dữ liệu).
- Danh bạ và tra cứu vẫn che như cũ. Từ 24/12/2026, `GET /service-manager/wallets` và `GET /service-manager/withdrawals` cũng trả `technician.phoneNumber`, `technician.email` đã che cho SM (Admin đầy đủ); `search` của SM ở `wallets` và `technician-cooperation` chỉ khớp họ tên, cần tìm theo số thì dùng contact-lookup. Lệnh rút của khách (`GET /service-manager/customer-withdrawals`, reconcile) cũng che `customer.phoneNumber`, `customer.email` với SM; `search` của SM khớp họ tên hoặc đúng trọn một SĐT/email. Các màn theo đơn, duyệt hồ sơ chưa đổi. Web xoá giá trị khi đóng ngăn, đổi người xem hoặc đăng xuất; không lưu vào cache hay URL.

**L07(c) · số đếm theo ô của hàng chờ.** Query giống `GET /service-manager/matching/queue` nhưng bỏ `bucket`, `sort`,
`page`, `pageSize` (gửi các tham số đó → 400).

```json
{ "success": true, "data": { "asOf": "2026-12-24T02:00:00.000Z", "unit": "dispatch_unit",
  "counts": { "waiting": 7, "active_matching": 3, "exhausted": 1, "closed_other": 2, "overdue": 1, "all": 25 } } }
```

- Đếm theo đơn vị điều phối: một booking lẻ, hoặc một lượt nhiều thiết bị (tính là 1).
- Một câu SQL `COUNT(*) FILTER` trên cùng CTE và cùng bộ lọc với danh sách, nên `counts[x]` luôn bằng `meta.total` của `queue?bucket=x` cùng bộ lọc.
- Đọc lỗi → **503**, không bao giờ trả số 0 giả; web hiện "không tải được", không hiện 0.
- Quyền kiểm trước và sau khi đọc.

Kiểm thử:
- Unit: `src/modules/technicians/service-manager-directory.spec.ts`, `src/modules/service-manager-matching/service-manager-matching.spec.ts`.
- PG (CI):
  - `test/sm-console-v4.e2e-spec.ts`: dạng lưu 0/84/+84, email khác hoa thường, đoạn số, sai vai, audit, audit lỗi qua trigger, thu quyền giữa chừng, `context` order/booking/general/restricted;
  - `test/sm-proactive-dispatch.e2e-spec.ts`: một lượt 2 thiết bị là 1 đơn vị, counts khớp từng bucket;
  - `test/app.e2e-spec.ts`: HTTP 200/400/403, `no-store`, chỉ POST.

## L08 · Sổ ví thợ: lọc, liên kết và tổng hợp kỳ (SM UAT closure 23/12, 24/12/2026)

Không migration, không mã quyền mới: đọc ví vẫn theo vai trò như trước (SM/Admin xem ví thợ; thợ chỉ xem ví mình).
Theo DECISIONS_R4 F6–F9.

**Danh sách** `GET /service-manager/wallets/:technicianId/transactions` và `GET /technician/wallet/transactions`
(envelope cũ, thêm tham số và trường, đều không bắt buộc):

- `dateFrom` / `dateTo`: ISO instant, `[dateFrom, dateTo)` như `QueueDateField`. Web gửi 00:00 giờ VN **kèm múi giờ** (`…T00:00:00+07:00` hoặc `Z`). Mốc phải có phần giờ và kết thúc bằng `Z` hoặc `±hh:mm`; chỉ có ngày (`2026-12-01`) hay có giờ mà không có múi giờ (`2026-12-01T00:00:00`) → 400. Backend đọc mốc một lần thành một thời điểm UTC, dùng chung cho SQL, phép so sánh và giá trị trả về `period.dateFrom/dateTo`. Dạng ISO không đọc được (tuần `2026-W49-1`, ngày thứ mấy trong năm `2026-335`) → 400. `dateFrom >= dateTo` → 400.
- `serviceOrderId` (UUID, chữ hoa hay chữ thường đều được) hoặc `orderCode` (mã chính xác, đã trim, ≤ 40 ký tự). Không gửi cả hai (400).
  Lọc theo liên kết thật, không bao giờ theo mô tả:
  - `SERVICE_ORDER`: chính `referenceId`;
  - `WARRANTY_CLAIM`: đơn của yêu cầu bảo hành;
  - `VOUCHER_FUNDING`: đơn của hoá đơn trong dòng tài trợ voucher;
  - `VOUCHER_REFUND`: đơn của hoá đơn trong dòng thu hồi tài trợ (`SUBSIDY_REVERSAL`) gắn với giao dịch đó, để `filtered.net` của một đơn trừ cả khoản thu hồi;
  - các loại khác không thuộc đơn nào.
  Cần cả `order:read_related` và `invoice:read_related` (đọc mới từ DB mỗi request). Thiếu một trong hai → **403** `RBAC_FORBIDDEN`.
- `referenceType`: `SERVICE_ORDER | WARRANTY_CLAIM | WITHDRAWAL_REQUEST | TOP_UP | ADMIN_ADJUSTMENT | VOUCHER_FUNDING | VOUCHER_REFUND | UAT_FIXTURE | NONE`
  (`NONE` = không có tham chiếu). `referenceId` (khớp nguyên, ≤ 128) bắt buộc phải có `referenceType` khác `NONE`, nếu không → 400.
- Thứ tự: `createdAt DESC, id DESC`. `meta.total` là tổng thật theo bộ lọc. `meta.linksAvailable`: người xem có đủ hai quyền hay không; thiếu thì `meta.linksMissingPermissions` (mã quyền) và `meta.linksUnavailableReason` (câu tiếng Việt để hiện, null khi đủ).
- Trường mới trên mỗi dòng:

```json
{ "direction": "debit", "signedAmount": -35000,
  "link": { "source": "WARRANTY_CLAIM", "serviceOrderId": "…", "serviceOrderCode": "FH-…", "warrantyClaimId": "…",
            "withdrawalRequestId": null, "withdrawalStatus": null, "voucherEntryKind": null } }
```

  - `signedAmount = balanceAfter − balanceBefore`. Dấu lấy từ số dư, không suy từ `type` (ADJUSTMENT có thể cộng hoặc trừ).
  - `link.source`: một trong các loại trên, hoặc `UNKNOWN`.
  - Đơn, mã đơn và yêu cầu bảo hành chỉ có khi người xem đủ hai quyền và tham chiếu trỏ tới bản ghi có thật. Không thì `null`: web hiện `referenceId` dạng chữ, không có link.
  - `voucherEntryKind`: loại dòng tài trợ voucher của giao dịch (`CASH_TECH_CREDIT` cho `VOUCHER_FUNDING`, `SUBSIDY_REVERSAL` cho `VOUCHER_REFUND`), các loại khác `null`.
  - `withdrawalRequestId`/`withdrawalStatus` (`PENDING|PROCESSING|SUCCESS|REJECTED|FAILED`) là trạng thái hiện tại của lệnh rút. Lệnh rút và tiền hoàn của nó trỏ cùng một lệnh.
  - Chỉ gắn nhãn "Admin" khi `link.source = ADMIN_ADJUSTMENT`.
  - Không tính số dư chạy từ các dòng kề nhau. Các dòng cùng transaction có cùng `createdAt`; dùng `balanceBefore`/`balanceAfter` của chính dòng đó.

**Tổng hợp** `GET /service-manager/wallets/:technicianId/transactions/summary` và `GET /technician/wallet/transactions/summary`:

- Cùng tham số trừ `page`/`limit` (gửi → 400). `no-store`.
- SM/Admin: id không phải thợ → 404 trước khi đọc gì.

```json
{ "success": true, "data": {
  "walletId": "…", "technicianId": "…", "asOf": "2026-12-23T08:00:00.000Z", "currentBalance": 465000, "balanceBeforeLedger": 200000,
  "period": { "dateFrom": "2026-11-30T17:00:00.000Z", "dateTo": "2026-12-31T17:00:00.000Z", "count": 57,
              "openingBalance": 500000, "credits": 315000, "debits": 350000, "net": -35000, "closingBalance": 465000 },
  "filtered": { "filters": { "type": "PLATFORM_FEE", "serviceOrderId": null, "orderCode": null, "referenceType": null, "referenceId": null },
                "count": 12, "credits": 0, "debits": 420000, "net": -420000 },
  "integrity": "OK", "inconsistentRows": 0 } }
```

- `period`:
  - Chỉ theo ví và `[dateFrom, dateTo)`. Không đổi theo bộ lọc loại, đơn hay tham chiếu.
  - Tính từ số dư ví trong một snapshot (REPEATABLE READ), không phụ thuộc thứ tự dòng: `openingBalance = W − Σ(after−before) của các dòng từ dateFrom` (không có dateFrom: trước dòng đầu tiên) và `closingBalance = W − Σ của các dòng từ dateTo` (không có dateTo: `W`).
  - Luôn đúng `openingBalance + credits − debits = closingBalance`.
- `filtered`: tập con theo bộ lọc, cùng điều kiện với danh sách. `null` khi không lọc loại, đơn hay tham chiếu. Web ghi rõ là tập con, không phải kết quả của kỳ.
- `balanceBeforeLedger = W − Σ` của mọi dòng (ví cũ có thể bắt đầu ở 200.000 mà không có dòng nào). Đây không phải lỗi.
- `integrity` (F8):
  - Kiểm từng dòng: `amount > 0`, `|after − before| = amount`, chiều khớp loại (`TOP_UP`, `ONLINE_EARNING`, `WITHDRAW_REFUND` phải cộng; `WITHDRAW`, `PLATFORM_FEE` phải trừ).
  - Có dòng sai → `LEDGER_INCONSISTENT`; `openingBalance`, `closingBalance`, `balanceBeforeLedger` là `null`; `credits`/`debits` vẫn trả.
  - Số không chắc chắn là `null`, không bao giờ là 0.
- `asOf` là thời điểm của snapshot, làm tròn **lên** mili giây, nên `dateTo = asOf` không bỏ sót dòng cùng mili giây. Khi phân trang, web cố định `dateTo = asOf` để dòng mới không làm xô trang. Một giao dịch bắt đầu trước `dateTo` nhưng commit sau vẫn có thể thêm dòng vào kỳ, nên số gần `asOf` là tạm.
- Đọc lỗi → **503**, không trả số 0. Danh sách giao dịch cũng trả 503 khi không đọc được trang hoặc liên kết.

**Finance trace** (`GET /service-orders/:id/finance-trace`): `technicianWalletTransactions[]` và
`warranty.claims[].walletTransactions[]` có thêm `walletId`. Trace qua đổi thợ có dòng của nhiều ví, nên web cộng theo `walletId`.
Không thêm giá trị `source` mới.

Phải deploy backend trước web: backend cũ trả 400 cho tham số mới.

Kiểm thử:
- Unit: `src/modules/wallet/wallet-ledger.spec.ts`, `src/modules/service-order-finance-trace/finance-trace.service.spec.ts`.
- PG (CI, `WALLET_LEDGER_ISOLATED_PG=1`): `test/wallet-ledger.e2e-spec.ts`. Bao gồm:
  - phân trang có dòng cùng `created_at`; tổng đúng;
  - kỳ cắt theo thời điểm thật; ví cũ bắt đầu ở 200.000;
  - lọc theo đơn qua yêu cầu bảo hành thật; tham chiếu không tồn tại → `null`; thiếu quyền → 403;
  - lệnh rút và tiền hoàn;
  - snapshot không thấy dòng chưa commit;
  - dòng sai → `LEDGER_INCONSISTENT`.
- Liên kết voucher chỉ có unit test.

## N01 + L03 · Hỗ trợ chung và khiếu nại sau hủy (SM UAT closure 23/12, 24/12/2026)

Theo DECISIONS_R4 E1–E9. Migration `1799200000002-SupportCaseScope`. Không có enum mới: case chung dùng `caseType = other`, khiếu nại sau hủy dùng `cancellation_review`. Web và app phân biệt bằng trường mới `scope`, **không** dựa vào `caseType`.

**`POST /support/cases/general`** (khách hoặc thợ; quyền `order:read_related` hoặc `profile:read_own`; giới hạn 10 lần / 10 phút):

```json
{ "requestId": "<uuid v4>", "category": "account_login", "message": "Tôi không đăng nhập được bằng số mới" }
```

- `category`: `account_login | profile_kyc | app_issue | wallet_payment | booking_help | other`. `booking_help` ("Đặt dịch vụ") chỉ dành cho khách (D10): thợ gửi → 400, không ghi gì.
- `message`: 10–2000 ký tự sau trim. Nội dung này cũng là tin nhắn đầu tiên trên kênh chat của người gửi, nên SM thấy hội thoại ngay trong Hộp thư.
- Gửi kèm trường đơn hoặc booking (`serviceOrderId`, `bookingId`…) → 400.
- 201: `data` có cùng dạng `GET /support/cases/mine/:id`, thêm `firstMessageId` và `reused`. `meta.replayed` = true khi gửi lại cùng `requestId` với cùng nội dung.
- 409 `SUPPORT_COMMAND_REUSED`: `requestId` đã dùng bởi tài khoản khác, cho loại khác hoặc nội dung khác.
- 409 `SUPPORT_OPEN_CASE_LIMIT`: tài khoản đã có 3 case chung đang mở.
- Một case chung chỉ ghi kết quả `no_action` hoặc `escalate_admin`; mã khác hoặc trường tiền → 409 `SUPPORT_ACTION_UNAVAILABLE`.
- Case chung đã đóng không có follow-up (`canFollowUp = false`). Muốn hỏi tiếp thì gửi case chung mới.

**`POST /support/cases/historical-appeals`** (chỉ thợ):

```json
{ "requestId": "<uuid v4>", "serviceOrderId": "<uuid>", "reason": "Tôi đã đến đúng giờ nhưng đơn bị hủy" }
```

- `evidenceRefs` (tùy chọn): 0–3 link ảnh khác nhau do `POST /media/upload` trả về. Link khác → 400. Không có ảnh thì bỏ trường này. Ảnh là một phần nội dung của `requestId`: gửi lại cùng id với ảnh khác → 409 `SUPPORT_COMMAND_REUSED`.
- SM đọc ảnh ở `evidenceRefs` của `GET /support/cases/:id`: đây là link ảnh mở trực tiếp, không phải id nên không gọi `GET /support/cases/:id/evidence/:evidenceId`. Khách không thấy.
- Khi trả `reused: true`, ảnh và lý do của lần gửi mới không được ghi.
- Chỉ áp dụng cho đơn **đã hủy** mà thợ từng nhận nhưng không còn phụ trách.
- Đơn không tồn tại, hoặc thợ chưa từng nhận đơn → 404 `OWNERSHIP_DENIED` (hai trường hợp trả giống nhau).
- Đơn chưa hủy, hoặc thợ vẫn đang phụ trách → 409 `SUPPORT_ACTION_UNAVAILABLE`.
- Mỗi (đơn, thợ) chỉ có một khiếu nại đang mở. Gửi thêm với `requestId` mới → 201, trả khiếu nại đang mở với `reused: true`.
- Khiếu nại không có khách và không có booking (`bookingId: null`): khách không thấy, chỉ có kênh chat giữa thợ và SM.
- Kết quả giới hạn giống case chung; không có follow-up.

**`GET /support/cases/mine/threads?scope=ORDER|GENERAL|HISTORICAL_APPEAL&page&limit≤50`** (khách hoặc thợ; `no-store`):

```json
{ "data": [{ "caseId": "…", "caseType": "other", "scope": "GENERAL", "category": "account_login", "caseStatus": "open", "channel": "customer",
  "context": { "serviceOrderId": null, "orderCode": null, "bookingId": null },
  "lastMessage": { "id": "…", "preview": "…", "createdAt": "…", "senderRole": "customer", "mine": true },
  "unreadCount": 0, "activityAt": "…" }],
  "meta": { "page": 1, "limit": 20, "total": 1, "totalPages": 1, "unreadThreads": 0 } }
```

- `unreadCount` là số tin của SM sau con trỏ đã đọc của chính người xem. Không bao giờ có case báo trễ nội bộ của thợ.

**Trường thêm vào các API sẵn có:**
- `GET /support/cases/mine`, `mine/:id` và `GET /support/cases`, `:id` có thêm `scope` (`ORDER | GENERAL | HISTORICAL_APPEAL`) và `category` (null nếu không phải case chung).
- Mỗi dòng của `GET /support/cases/inbox` có thêm `subject: { scope, category, caseType }`. Case chung không có đơn, nên web hiện `category` thay cho nhãn "Đơn sửa chữa".
- `mine`, `mine/:id` và `mine/:id/chat*` nhận `order:read_related` **hoặc** `profile:read_own`.
- Thông báo lưu DB khi có case mới chỉ gửi cho SM đang hoạt động và có `support:read_all`.

## D3 · Hoàn tiền hai người: SM đề xuất, Admin duyệt (SM UAT closure 23/12, PO chốt lại 24/12/2026)

Theo DECISIONS_R4 A2–A5 và C1–C10; quyết định PO 24/12/2026 thay C8: **SM đề xuất, ADMIN duyệt**, SM không duyệt nữa. Migration `1799200000003-SupportCaseRefundProposals` và `1799200000007-RefundAdminApproval`.

Quyền:
- `refund:propose` chỉ bật cho **từng tài khoản SM**, qua `PUT /admin/rbac/service-manager/accounts/:userId/permissions/:code`; không có trên màn bật quyền cho cả role (PUT cho cả role trả 422).
- `refund:approve` là quyền của **role Admin**. Không bật được cho SM (PUT theo tài khoản hay cả role đều 422). Tài khoản SM còn thiết lập `refund:approve` cũ thì thiết lập đó không còn tác dụng: 403 ở hàng chờ, duyệt và từ chối.

Mỗi lệnh đọc lại quyền của chính tài khoản trong transaction, nên quyền vừa thu hồi có hiệu lực ngay.

**`POST /support/cases/:id/refund-proposals`** (SM phụ trách hồ sơ; cần `refund:propose`, `support:resolve`, `support:read_all`, `invoice:read_related`):

```json
{ "commandId": "<uuid v4>", "expectedVersion": 3, "amount": 150000, "liableParty": "platform", "reason": "Bảo hành không khắc phục được", "evidenceRefs": [] }
```

- Chỉ áp dụng cho hồ sơ `warranty_dispute` đang mở, có đơn và có khách, hoá đơn đã thanh toán, không phải case chung hay khiếu nại sau hủy, không đang tạm dừng an toàn, không có phương án đặt lại đang chạy.
- Hoá đơn có voucher: bắt buộc gửi `grossRefundVnd`, `amount` (phần khách thực nhận) được phép bằng 0. Hoá đơn thường: không gửi `grossRefundVnd`, `amount > 0`.
- `amount` không vượt phần còn hoàn được = tổng hoá đơn − đã hoàn − các đề xuất khác đang chờ của cùng đơn.
- Sau khi lưu xong, mỗi Admin đang hoạt động có `refund:approve` nhận một thông báo `SUPPORT_REFUND_PROPOSED` (`referenceType: SUPPORT_CASE`, `referenceId`: id hồ sơ); gửi lại cùng `commandId` không báo lại, lỗi gửi không ảnh hưởng đề xuất.
- Đề xuất **không chuyển tiền**. `workflowVersion` của hồ sơ tăng 1; đề xuất hết hạn sau 72 giờ.
- 201 `{ data: { receipt }, meta: { replayed } }`. Mỗi hồ sơ có tối đa một đề xuất đang chờ và một đề xuất đã thực hiện.

**`POST …/refund-proposals/:pid/approve`** `{ commandId }` (**chỉ Admin**; cần `refund:approve`, `support:read_all`, `order:read_related`, `invoice:read_related`; **không** phải người đề xuất, **không** phải SM phụ trách hồ sơ):

- Thực hiện hoàn tiền ngay trong cùng transaction, đóng hồ sơ `RESOLVED` / `refund_to_wallet`. `assignedManagerId` vẫn là người đề xuất.
- 200 `receipt.kind = REFUND_EXECUTED`, có `customerWalletTransactionId` (null với hoá đơn có voucher).
- 409 `REFUND_PROPOSAL_STALE`: hồ sơ, hoá đơn hoặc số đã hoàn của đơn đã đổi sau khi đề xuất. Đề xuất vẫn chờ; nên rút và đề xuất lại.
- 409 `REFUND_EXECUTION_FAILED`: quy tắc hoàn tiền từ chối (ví dụ vượt số khách đã trả). Đề xuất chuyển `FAILED` kèm `failureCode`, không có tiền nào chuyển.
- 503: hệ thống bận (khoá, deadlock). Gửi lại cùng `commandId`.
- Gửi lại cùng `commandId` thì trả đúng kết quả cũ (`meta.replayed`).

**`POST …/:pid/reject`** `{ commandId, note (10–500) }`: cùng điều kiện với người duyệt. **`POST …/:pid/withdraw`** `{ commandId }`: chỉ người đề xuất.

**`GET /support/cases/:id/refund-proposals/context`** (SM, Admin; `support:read_all`). Gọi trước khi mở form đề xuất. Chỉ đọc; lúc propose hệ thống kiểm lại toàn bộ.

```json
{ "caseId": "…", "invoiceId": "…", "invoicePaid": true, "hasVoucher": true, "invoiceGrandTotalVnd": 400000, "refundedBeforeVnd": 0,
  "pendingProposedVnd": 0, "remainingRefundableVnd": null,
  "grossRefund": { "originalGrossVnd": 400000, "refundedGrossVnd": 100000, "maxGrossRefundVnd": 300000 } }
```

- `hasVoucher: true`: bắt buộc gửi `grossRefundVnd` (từ 1 đến `grossRefund.maxGrossRefundVnd`); `amount` (phần khách thực nhận) được phép bằng 0. `remainingRefundableVnd` là null.
- `hasVoucher: false`: không gửi `grossRefundVnd`; `amount` từ 1 đến `remainingRefundableVnd` (= tổng hoá đơn − đã hoàn − các đề xuất khác đang chờ của cùng đơn).
- Hồ sơ không có hoá đơn: `invoiceId: null`, các số tiền null.

**`GET /support/cases/:id/refund-proposals`** (`support:read_all`) và **`GET /support/refund-proposals?page&limit≤50`** (hàng chờ duyệt, **chỉ Admin** có `refund:approve`, cũ nhất trước).
- Ở danh sách theo hồ sơ, `capabilities.canApprove/canReject` được tính cho chính người gọi, từ quyền đọc mới của tài khoản: phải là Admin có `refund:approve` (cùng `support:read_all`, `order:read_related`, `invoice:read_related`), không phải người đề xuất, không phải SM phụ trách hồ sơ. SM luôn thấy `false`, kể cả khi còn thiết lập `refund:approve` cũ.
- `proposedByName` và `decidedByName` chỉ là tên hiển thị, không có SĐT hay email.

Mỗi dòng:

```json
{ "id": "…", "caseId": "…", "status": "PENDING", "amountVnd": 150000, "grossRefundVnd": null, "funded": false, "liableParty": "platform",
  "reason": "…", "invoiceGrandTotalVnd": 400000, "refundedBeforeVnd": 0, "remainingRefundableVnd": 400000,
  "proposedBy": "…", "proposedByName": "Quản lý A", "proposedAt": "…", "expiresAt": "…", "decidedBy": null, "decidedByName": null, "decidedAt": null, "decisionNote": null, "failureCode": null,
  "customerWalletTransactionId": null, "capabilities": { "canWithdraw": false, "canApprove": true, "canReject": true } }
```

`status`: `PENDING | EXECUTED | REJECTED | WITHDRAWN | EXPIRED | FAILED`. Đề xuất quá hạn hiện `EXPIRED` ngay cả khi chưa có lệnh nào đánh dấu.

**Resolve chung** (`POST /support/cases/:id/resolve`):
- Hồ sơ có đề xuất đang chờ còn hạn → 409 với mọi kết luận.
- `resolutionCode: refund_to_wallet` → 409 `REFUND_REQUIRES_APPROVAL` với **mọi** hồ sơ, dù đã từng có đề xuất hay chưa; hồ sơ và ví không đổi. Muốn hoàn tiền thì tạo đề xuất để Admin duyệt.
- Các kết luận khác giữ nguyên.

## D2 · Bản nháp đặt lịch do SM soạn cho khách (SM UAT closure 23/12, 24/12/2026)

Theo DECISIONS_R4 D1–D14. Migration `1799200000004-AssistedBookingDrafts`. Bản nháp cá nhân của khách (`/booking-drafts/current`) không bị đọc hay ghi.

**Quyền (yêu cầu 27/12/2026).** Mã `booking:draft_assist` là quyền mặc định của vai trò SM (migration `1799600000000-AssistedDraftChat`); Admin tắt được theo vai trò hoặc từng tài khoản. Mỗi lệnh còn kiểm lại trong transaction `booking:read_all`, `support:read_all` và `support:resolve`.

**Điều kiện hồ sơ (yêu cầu 27/12/2026, thay FH-04).** Chỉ SM đang phụ trách hồ sơ (`assignedManagerId`) được soạn. Hồ sơ phải `OPEN` hoặc `IN_REVIEW` và có kênh chat với khách, đã có hoặc chưa có đơn, mọi chủ đề. `historical_appeal` và `technician_delay` bị từ chối.

**Nội dung yêu cầu (`request`).** Cùng dạng khách tự gửi: `{ "kind": "booking", "data": CreateBookingDto }` hoặc `{ "kind": "visit_group", "data": CreateVisitGroupDto }`.
- `mode: "scheduled"` kèm `date` và `slot`, hoặc `mode: "urgent"` ("Tới ngay", SM-01) không có `date`/`slot` (gửi kèm thì 400). `schedule` trả `{mode, date, slot}`, với `urgent` thì `date` và `slot` là null.
- Không được gửi: `photoUploadIds`, `mediaUrls`, `aiDiagnosisId`, `aiSessionId`, `idempotencyKey`, `preferredStartAt`, `preferredEndAt`.
- Các trường chữ không chứa đường dẫn hay ký tự điều khiển.
- `addressId` phải là địa chỉ đã lưu của khách trong hồ sơ và không nằm ở vùng tạm dừng.
- `visit_group` chỉ dùng được khi tính năng đặt nhiều thiết bị đang mở.

### Endpoint cho SM (`@Roles(SERVICE_MANAGER)`)

| Endpoint | Việc |
|---|---|
| `GET /assisted-booking-drafts/context?caseId=` | `{ addresses[{id,label,text,isDefault,areaPaused}], pendingVisitQuotaOk, customerSuspended, visitGroupEnabled, ttlHours: 48, workflowVersion }`. Không trả SĐT hay email. |
| `GET /assisted-booking-drafts?caseId=` | 20 bản nháp mới nhất của hồ sơ |
| `POST /assisted-booking-drafts/preview` `{caseId, request}` | Không ghi gì. Trả `{ quote: {lines[], computedAt, fingerprint}, availability: {slotValid, areaPaused, pendingVisitQuotaOk, customerSuspended} }` |
| `POST /assisted-booking-drafts` `{caseId, commandId(uuid v4), request, contextNote?(≤500), expectedQuoteFingerprint}` | 201. Tạo bản nháp `PENDING` và báo khách. **Không tạo lịch.** |
| `PATCH /assisted-booking-drafts/:id` `{commandId, expectedVersion, request, contextNote?, expectedQuoteFingerprint}` | Sửa bản nháp đang chờ; `version` tăng 1; khách được báo lại |
| `POST /assisted-booking-drafts/:id/withdraw` `{commandId}` | Chỉ người soạn mới rút được |

- `quote.lines[]`: `{serviceId, serviceName, pricingMode, unitPriceVnd|null, quantity, variantCode|null, scope|null}`. Không có tổng tiền hay hoa hồng.
- "availability" chỉ gồm: buổi còn hợp lệ, vùng không tạm dừng, khách còn lượt chờ. Đây **không** phải lịch rảnh của thợ.
- Hạn bản nháp = sớm hơn giữa lúc buổi hẹn bắt đầu (nếu là buổi tối đang diễn ra thì lúc buổi kết thúc) và 48 giờ sau khi gửi; bản "Tới ngay" là 48 giờ.
- Mỗi hồ sơ chỉ có một bản nháp `PENDING`.
- Hồ sơ được kết luận (resolve/reject, hoặc hoàn tiền D3 được duyệt) thì các bản nháp đang chờ chuyển `INVALIDATED` (`invalidatedReason: CASE_CLOSED`).

### Endpoint cho khách (`@Roles(CUSTOMER)`)

| Endpoint | Việc |
|---|---|
| `GET /assisted-booking-drafts/mine?caseId&status&page&limit≤50` | Danh sách, mới nhất trước. `caseId` (uuid) lọc theo một hồ sơ; luôn chỉ trong bản nháp của chính khách, hồ sơ của người khác trả danh sách rỗng |
| `GET /assisted-booking-drafts/mine/:id` | Chi tiết, kèm `address{id,label,text,areaPaused}`, `proposedByName`, `currentQuote` tính lại lúc đọc, `availability` và `quoteChanged` |
| `POST /assisted-booking-drafts/mine/:id/accept` `{operationKey(uuid v4), expectedVersion, quoteFingerprint}` | Chung RiskLimit với `booking-create` |
| `POST /assisted-booking-drafts/mine/:id/decline` `{operationKey, expectedVersion, note?(1–500)}` | Từ chối, không tạo lịch |

- Bản nháp của khách khác hiện là 404. SM gọi route của khách bị 403.
- Accept tạo lịch đúng như khách tự đặt, khách là người thực hiện: hệ thống kiểm lại buổi hẹn, vùng, hạn mức 2 lượt chờ, quyền sở hữu địa chỉ và tình trạng khoá đặt lịch.
- `quoteFingerprint` gửi lên phải là `currentQuote.fingerprint` mà khách đã xem. Nếu giá hoặc phạm vi thực lưu vào lịch khác đi thì trả 409 `ASSISTED_DRAFT_QUOTE_CHANGED`, kèm `details.quote` (báo giá mới) và `details.version`. Khi đó không có gì được tạo.
- Gửi lại cùng `operationKey` trả đúng `bookingId`/`visitGroupId` cũ (`meta.replayed: true`). Cùng mã mà nội dung khác thì trả 409 `SUPPORT_COMMAND_REUSED`.
- 409 `SUPPORT_ACTION_UNAVAILABLE` khi bản nháp đã hết hạn (chuyển `EXPIRED`) hoặc không còn hiệu lực (chuyển `INVALIDATED`). Lý do không còn hiệu lực: hồ sơ đã đóng, đổi người phụ trách, hoặc người soạn bị thu quyền.

**Mẫu phản hồi** (`{ data: { receipt, draft }, meta: { replayed } }`):

```json
{ "data": { "receipt": { "kind": "ASSISTED_DRAFT_ACCEPTED", "draftId": "…", "caseId": "…", "status": "ACCEPTED", "version": 2,
  "bookingId": "…", "visitGroupId": null, "at": "2026-12-24T02:10:00.000Z" },
  "draft": { "id": "…", "caseId": "…", "status": "ACCEPTED", "version": 2, "kind": "booking",
    "schedule": { "mode": "scheduled", "date": "2026-12-26", "slot": "morning" }, "request": { "kind": "booking", "data": { } },
    "quote": { "lines": [], "computedAt": "…", "fingerprint": "<64hex>" }, "contextNote": null, "proposedBy": "…",
    "expiresAt": "…", "decidedAt": "…", "declineNote": null, "invalidatedReason": null, "bookingId": "…", "visitGroupId": null,
    "capabilities": { "canRevise": false, "canWithdraw": false, "canAccept": false, "canDecline": false } } },
  "meta": { "replayed": false } }
```

**Loại thông báo:** `ASSISTED_BOOKING_DRAFT_PROPOSED`, `…_REVISED` và `…_WITHDRAWN` gửi cho khách; `…_ACCEPTED` và `…_DECLINED` gửi cho SM. Tất cả có `referenceType: SUPPORT_CASE` và `referenceId: caseId`.

### Thẻ đơn nháp trong chat và khách chỉnh trước khi xác nhận (yêu cầu 27/12/2026)

- Gửi hoặc sửa bản nháp thì backend tự ghi một tin vào kênh `customer` trong cùng transaction rồi phát `support-chat:message`. Gửi lại cùng `commandId` không sinh tin thứ hai.
- Mọi tin chat (REST và socket) có `assistedDraft`: null, hoặc `{id, caseId, status, version, kind, schedule, quote, contextNote, expiresAt, bookingId, visitGroupId}` theo trạng thái lúc đọc, không có địa chỉ. Một bản nháp có thể có nhiều tin; client chỉ vẽ thẻ ở tin mới nhất.
- Socket `support-chat:draft` `{caseId, channel: 'customer', draft}` tới phòng hồ sơ và phòng cá nhân của khách khi sửa, rút, xác nhận, từ chối.
- `POST /assisted-booking-drafts/mine/:id/preview {request}`: khách xem lại giá sau khi chỉnh, không ghi gì. Trả như preview của SM.
- `accept` nhận thêm `request` tùy chọn (cùng dạng, cùng luật như trên): lịch được tạo theo nội dung khách đã chỉnh, bản nháp lưu lại đúng nội dung đó. Không đổi được `kind` và dịch vụ (400). `quoteFingerprint` khi đó lấy từ preview của khách. `request` nằm trong fingerprint của `operationKey`. Riêng khách được kèm `photoUploadIds` (ảnh chính khách đã tải lên, kiểm quyền như đặt lịch thường); mã ảnh chỉ lưu ở lịch, không lưu lại trong bản nháp.
- `accept` nhận thêm `inspectionFeeConsent: {policyVersion}` ở mức ngoài cùng, cạnh `guaranteeConsent` (28/12/2026); lấy `policyVersion` từ `GET /inspection-fee/policy`. Luật như khi khách tự đặt: phí đang bật và có thiết bị cần kiểm tra báo giá mà thiếu thì 422 `INSPECTION_FEE_CONSENT_REQUIRED`, sai phiên bản thì 409 `INSPECTION_FEE_POLICY_CHANGED`, cả hai kèm `details.policy`; không có gì được tạo, bản nháp vẫn `PENDING` và giữ nguyên `version`. Lượt nhiều thiết bị gửi một lần cho cả lượt. Có khoản đảm bảo thì không có điều khoản phí, kể cả khi gửi cả hai. Không gửi trường này trong `request` (400), cả nhân viên lẫn khách. `policyVersion` nằm trong fingerprint của `operationKey`: cùng mã mà khác đồng ý thì 409 `SUPPORT_COMMAND_REUSED`. Không thu tiền khi xác nhận.

## Thẻ số tab "Hồ sơ" · `GET /support/cases/counts` (wireframe web 24/12/2026)

Quyền giống `GET /support/cases`: SM hoặc Admin có `support:read_all`. Thiếu quyền thì 403, không bao giờ trả số 0 thay cho lỗi.

Nhận đúng các tham số lọc của danh sách: `actionable`, `stopOrReplace`, `unassigned`, `overdue`, `caseType`, `bookingId`, `serviceOrderId`, `assignedManagerId`, `code`, `search`, `scope`, `category`. Bỏ qua `status`, `statusGroup`, `page`, `limit` và `sort`.

- Số được đếm bằng một câu lệnh, nên 4 thẻ cùng một thời điểm.
- `actionable=true` ("Đến lượt bạn") cần thêm `support:resolve` như danh sách, và trả `appliedScope: "actionable"`.

```json
{ "data": { "total": 128, "open": 12, "inReview": 7, "resolved": 100, "rejected": 9, "closed": 109 } }
```

- Thẻ **Tổng** = `total`, **Đang mở** = `open`, **Đang rà soát** = `inReview`, **Đã đóng** = `closed` (= `resolved` + `rejected`).
- Bấm thẻ "Đã đóng": gọi danh sách với `statusGroup=closed` và cùng bộ lọc; `meta.total` bằng `closed`. Gửi cả `status` lẫn `statusGroup` thì 400 (cả hai route).
- `scope`: `ORDER` (gắn đơn), `GENERAL` (hỗ trợ chung), `HISTORICAL_APPEAL` (khiếu nại sau hủy). `category`: chủ đề của hồ sơ `GENERAL` (`account_login`, `profile_kyc`, `app_issue`, `wallet_payment`, `booking_help`, `other`); ghép với scope khác thì rỗng.
- Số 0 ở đây là số thật. Khi gọi lỗi, web hiện "Chưa tải được".

## UAT 25/12/2026 (FH-02, 03, 08, 10, 12)

- `GET /support/cases/inbox`: thêm `lastMessage: {...} | null`, `openedAt: ISO`, `isNew: boolean`. Ca chưa có tin nằm ở kênh của người mở; `unreadOnly` và `counters.unreadThreads` tính cả ca mới.
- `GET /service-orders/:id` (và lịch sử của thợ khi đơn đã huỷ): `cancellation: { by: 'customer'|'technician'|'service_manager'|'system'|null, reason, at, quoteDispute: { decision: 'REASONABLE'|'UNREASONABLE'|'REVISION_REQUESTED', decidedAt, caseId } | null } | null`. `caseId` chỉ có với nhân viên có `support:read_all`.
- `invitations[].technician: { id, fullName, avatarUrl, ratingAverage, ratingCount, trades[] } | null` cho khách ở `GET /bookings/:id`, `GET /visit-groups/:id` (`items[].booking.invitations`) và kết quả hai `POST .../shortlist`.
- Số thẻ: `GET /service-manager/technicians/counts` `{availability, verificationStatus}`, `GET /service-manager/customers/counts` `{status, identityStatus|null}`, `GET /service-manager/technician-cooperation/counts` `{state, returnStatus}`, `GET /service-manager/checkin-face-reviews` `meta.counts {pending, approved, rejected}`. Mỗi nhóm theo các bộ lọc khác, bỏ qua bộ lọc của chính nó.
- Hỗ trợ tài khoản, SM chủ ca, `support:resolve` + `support:read_all` + `user:read_all`:
  - `GET /support/cases/:id/account-help` -> `{ person, actions: { passwordReset: {available, reason, lastRequestedAt}, profileUpdate: {available, reason, fields} }, history: [{at, action: 'PASSWORD_RESET_SENT'|'PROFILE_UPDATED', byName, summary}] }`; `person.identityStatus` null khi thiếu `technician:verify`.
  - SM-06 (27/12): `passwordReset` thêm `lastSentTo` (email che) và `retryAt` (lúc gửi lại được, null khi gửi được ngay; chỉ là thời điểm, không có mã); `POST .../password-reset` trả thêm `retryAt`. Máy chủ thư lỗi: 503 "Chưa gửi được email đặt lại mật khẩu. Vui lòng thử lại sau một phút.", không ghi lịch sử.
  - SM-06 (27/12): `GET /support/cases/:id` thêm `requester {userId, role, fullName, status, emailMasked, phoneMasked}` (tên và liên hệ che là null khi thiếu `user:read_all`), `assignedManager {id, fullName}`, `escalation {state: WAITING_ADMIN|ANSWERED|CLOSED, escalatedAt, escalatedBy, reason, evidenceRefs, adminResponse}` (null khi chưa chuyển). Chuyển quản trị viên không đổi quản lý phụ trách.
  - `POST .../password-reset {requestId}` -> `{ sentTo, requestedAt }`; mã chỉ tới email của người đó, cùng giới hạn với quên mật khẩu công khai.
  - `PATCH .../profile {requestId, fullName 2-200, reason 10-300}` -> như GET. Danh tính đã xác minh thì không sửa được. Gửi lại cùng `requestId` không gửi mã hay sửa lần hai.

## Nhãn vấn đề và ảnh trong Hội thoại (SM-04, 27/12/2026)

**`GET /support/cases/inbox`**, mỗi hàng có thêm:

- `subject.target`: `{ type: 'INITIAL_QUOTATION' | 'ADDITIONAL_COST', id }` khi ca là tranh chấp báo giá, còn lại null. `caseType` vẫn là `quote_dispute` cho cả hai loại.
- `subject.reasonSnippet`: lời khách hoặc thợ đã báo, một dòng, tối đa 160 ký tự. Null khi ca do quản lý hoặc hệ thống mở. Không bao giờ là ghi chú nội bộ.
- `needs`: `CLAIM` (chưa ai nhận), `SM` (người phụ trách), `ADMIN` (đã chuyển quản trị viên), null khi ca đã đóng hoặc đang chờ khách hay thợ mới trả lời đề xuất đặt lại.
- `context.area`: quận, tỉnh của lịch hẹn; null khi thiếu `order:read_related`. Không trả địa chỉ.

**Ảnh trong chat hỗ trợ** (migration `1799800000000-SupportCaseChatImages`, dev-release `support-case-chat-images-dev-release.ts`):

- Gửi: `POST /support/cases/mine/:id/chat/attachments` và `POST /support/cases/:id/chat/:channel/attachments`, multipart `file` + `clientMessageId`. Quyền gửi giống tin chữ. Chỉ JPG, PNG, WebP, tối đa 10 MB; loại khác 400, tệp quá lớn 413.
- Trả `{ data: message, meta: { duplicate } }`. Gửi lại cùng `clientMessageId` trả tin đã lưu; cùng mã cho nội dung khác là 409 `SUPPORT_CHAT_CLIENT_ID_REUSED`. Ca đã đóng là 403 `SUPPORT_CHAT_READ_ONLY`, không lưu tệp.
- Mọi tin chat (REST và socket) có `attachment: { kind: 'image', mimeType } | null`. Tin ảnh có `content` cố định "Đã gửi ảnh" để danh sách và bản app cũ vẫn đọc được; client vẽ ảnh thì không hiện dòng này.
- Xem: `GET /support/cases/mine/:id/chat/messages/:messageId/attachment` và `GET /support/cases/:id/chat/:channel/messages/:messageId/attachment` trả thẳng byte ảnh, không lưu cache. Sai ca, sai kênh hoặc tin chữ đều 404. Ca đã đóng vẫn xem được.

## Tranh chấp chi phí phát sinh (SM-03, 27/12/2026)

Migration `1799700000000-QuoteDisputeTarget`, dev-release `quote-dispute-target-dev-release.ts`. Dùng chung `quote_disputes` và ca `quote_dispute`.

- `POST /additional-costs/:id/report {requestId, reason, itemIds?, evidenceRefs?}` -> `{ supportCaseId, caseCode, additionalCost }`. Khách gửi khi khoản đang chờ duyệt và còn hạn; thợ gửi trong 7 ngày sau khi khách từ chối. Gửi lại cùng `requestId` trả ca đã có; mỗi khoản chỉ có một ca.
- Mỗi khoản phát sinh trả thêm `dispute: { status, supportCaseId, caseCode, conclusionText, … } | null`. Khi `status = OPEN`: duyệt, từ chối, thay thế đều 409 `QUOTATION_UNDER_REVIEW` và khoản không tự hết hạn.
- Kết luận qua `POST /support/cases/:id/quote-dispute/decision`: `REASONABLE` mở lại khoản đó với đủ thời gian duyệt như lúc gửi; `UNREASONABLE` và `REQUEST_REVISION` hủy đúng khoản đó, thợ gửi bản mới qua `supersedesId`. Khi thợ là người phản ánh thì chỉ có `REASONABLE`, `UNREASONABLE` và chỉ ghi nhận. Đơn, khoản đảm bảo, kết quả lần đến và phần đã duyệt không đổi.
- `quoteDispute` trong chi tiết ca của SM thêm `targetType`, `additionalCostRequestId`, `targetPending`, `proposalReason`, `proposalPhotoUrls`; `quotationId` và `guarantee` là null với khoản phát sinh.
- `GET /support/cases`, `:id`, `mine`, `mine/:id` và `mine/threads` có thêm `target: { type, id } | null`, giống `subject.target` của inbox.
