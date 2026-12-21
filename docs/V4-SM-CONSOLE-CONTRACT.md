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
| `actionableCases` | Ca phân biệt: `open` chưa ai nhận; hoặc của chính SM ở `open`/`in_review`. Loại: ca kết thúc, ca của SM khác, ca đang chờ Admin (`resolutionCode = escalate_admin`), ca có đề nghị đặt lại `PENDING` chờ khách. Ca Admin đã trả lời (`admin_responded`) **có** tính, vì SM chủ ca chốt. | thiếu `support:resolve` | Hồ sơ đã lọc / mở ca |
| `pendingProfileReviews` | Hồ sơ ở bước `profile_review` của đúng hàng chờ trang Duyệt hồ sơ. `unavailable` nếu danh sách nguồn chạm trần 200 (không còn chính xác). | — | `/console/admin/profile-reviews` |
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

- `items` tối đa 12, chỉ từ các nguồn không bị `hidden`/`unavailable`. Thứ tự: quá hạn → hạn gần (`dueAt` = `respondBy`
  của ca) → chờ lâu nhất (`updatedAt` tăng dần) → id.
- `reason` của ca: `Chưa có người phụ trách`, `Bạn đang phụ trách`, `Quản trị viên đã trả lời, chờ bạn chốt`.
- `label` dùng mã đơn nếu có `order:read_related`, nếu không thì mã ca `#XXXXXXXX`.
- KPI Tổng quan cũ giữ nguyên, không lấy từ endpoint này.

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

## Kiểm thử

- Unit: `src/modules/support-cases/sm-console-v4.spec.ts`, `src/modules/service-orders/order-phone-lookup.spec.ts`.
- Native PG (CI, cờ `SM_CONSOLE_V4_ISOLATED_PG=1`): `test/sm-console-v4.e2e-spec.ts` — hàng hộp thư/phân trang khi trùng giờ,
  unread và tổng hợp, tìm SĐT 0/+84/84 và thợ đã rời đơn, hai SM nhận cùng ca với version 0, version cũ → 409.
- Không migration, không index mới, không dev-release.
