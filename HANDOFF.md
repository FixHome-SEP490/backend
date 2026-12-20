# Cập nhật quyền và static checks 20/12/2026

Thông tin dưới đây thay thế trạng thái quyền/kiểm tra của lượt code-only trước. User đã cho phép static checks, commit/push và PR vào dev qua gate. Typecheck/lint/git diff --check: PASS ở cả hai repo (Backend 11 warnings/0 errors; Web 0 warnings). Đã sửa TS2554 tại support-cases-envelope.spec.ts bằng actor hợp lệ, không nới signature. Runtime tests chưa chạy local. Fetch mới: Backend origin/dev đi trước HEAD 4 commit, Web không lệch. Merge/release BLOCKED: migration 1798600000000 chưa có PG evidence và integration release được kiểm chứng trước preflight từ chối pending migration; merge dev sẽ tự deploy. Không sửa hoặc bỏ gate. Chuẩn bị commit/push và draft PR để review; trạng thái remote xem kết quả phiên làm việc.

# FixHome SM F01–F08 — bàn giao CODE ONLY

## 1. Kết quả và phạm vi

Đã sửa code Backend/Web theo bộ 00–12 và các chỉ thị ghi đè của người dùng. **TEST NOT RUN; runtime/UAT/PG/Mobile NOT VERIFIED.** Không merge vào dev, deploy, auto-merge, đổi workspace hoặc tạo nhánh/worktree mới. Thay đổi đang ở working tree, chưa commit/push; không kích hoạt CI thay người dùng.

| Repo | Nhánh/checkpoint sau cập nhật dev | Bản bàn giao |
| --- | --- | --- |
| Backend | hoang_sm_r2 · a29965b6590580fb44451d17ee5104bd97d166e7 | HEAD + diff working tree |
| Web | hoang_sm_ux · fbee7dd76b4e7e91a22da359bd541baef8102fb9 | HEAD + diff working tree |

Đã cập nhật từ dev **về** nhánh hiện tại bằng fast-forward, giữ lịch sử cũ (BE trước: 94b50f19e6ab2fa83a6a84d5f20508d5b595e197; Web trước: 19c52535b9f684af8efa1077114bc6a1b6d97bde). Không có SHA triển khai mới, PR/pipeline/DEV URL hay fixture được xác nhận trong lượt này. Không dùng CI của base làm bằng chứng cho patch.

## 2. Trước → sau theo từng yêu cầu

| Mã | Baseline | Source đã thay đổi | Bằng chứng |
| --- | --- | --- | --- |
| F01 | CONFIRMED tại base; đã sửa source | Guard legacy solo trước consent; eligibility chung vẫn dùng cho propose/accept, kiểm safety pause dưới khóa order. | [BE](src/modules/technician-assignment/technician-assignment.service.ts) · [Web](../web/src/components/console/TechnicianReplacementPanel.vue) |
| F02 | CONFIRMED tại base; đã sửa source | Intake SM nhận technician_replacement; lookup/reuse tương đương giữ owner; participant và customer stop dùng khóa Booking → Order. | [BE](src/modules/support-cases/manager-intake.ts) · [Web](../web/src/api/support-cases.api.ts) |
| F03 | CONFIRMED tại base; đã sửa source | Chặn generic closure khi pending/accepted; accepted chưa có order không chốt; có order chỉ REBOOKED; khóa case khi confirm; terminal giữ link cho khách. | [BE](src/modules/support-cases/rebook-closure.ts) · [Web](../web/src/components/console/RebookProposalPanel.vue) |
| F04 | CONFIRMED tại base; đã sửa source | Chốt Admin chỉ owner/no_action/public note/version, không hold; giữ hoàn tất có transaction/audit và conflict NOWAIT; không đổi logic tiền. | [BE](src/modules/support-cases/admin-closure.ts) · [Web](../web/src/pages/console/SupportDetailPage.vue) |
| F05 | CONFIRMED tại base; đã sửa source | CTA chính theo capability, không legacy song song proposal, nhãn tạm giữ đúng bước hoàn tất và kết quả công khai. | [Web](../web/src/pages/console/SupportDetailPage.vue) |
| F06 | CONFIRMED tại base; đã sửa source | Unread batch theo page/người đọc, scope epoch chat, chống phản hồi cũ/dedup unread, foreground read, single-flight và đọc bù POST không rõ kết quả. | [BE](src/modules/support-cases/support-cases.service.ts) · [Web](../web/src/composables/useSupportChat.ts) |
| F07 | CONFIRMED tại base; đã sửa source | Event tối thiểu sau commit qua PostgreSQL NOTIFY, người nhận scoped; refresh exact-case/dirty rerun và booking-only notification ghim card hiện có. | [BE](src/database/migrations/1798600000000-SupportCaseChangeNotify.ts) · [Web](../web/src/composables/useSupportCaseRefresh.ts) |
| F08 | CONFIRMED tại base; đã sửa source (giữ Backend follow-up) | Follow-up theo canFollowUp của parent terminal, độc lập readOnly đơn và completion window thường; vẫn child mới/chat riêng. | [BE](src/modules/support-cases/follow-up.ts) · [Web](../web/src/components/customer/OrderComplaintPanel.vue) |

Chi tiết nguồn và trạng thái từng phép kiểm: [evidence.jsonl](evidence.jsonl). Chưa có bằng chứng tranh chấp PostgreSQL hoặc hành vi trình duyệt; CODE_ONLY không đồng nghĩa PASS.

## 3. Tái sử dụng và review

Tái dùng CreateSupportCaseDialog/support-cases.api, RebookProposalPanel/TechnicianReplacementPanel, SupportWorkbenchPanel/SupportDetailPage, OrderComplaintPanel/PartySupportChat, useSupportChatThread/SupportChatThread và FhButton/FhConfirmDialog. BookingDetailPage dùng lại OrderComplaintPanel để đọc case ghim; không tạo hệ chat, socket hoặc workflow booking mới. Chat booking, tel: và ContactAttemptsPanel giữ riêng, không tự gọi hay ghi nhật ký cuộc gọi.

Review tách lượt nhưng **không độc lập**: BA/PM đối chiếu F01–F08 và override; Tech Lead/Senior rà controller → service → entity, khóa/CAS, compatibility; Security rà owner/RBAC và payload event tối thiểu; Tester/QA rà nhánh âm/cạnh tranh bằng source, cập nhật assertion hồi quy cũ và thêm test nguồn cho closure/event. Không tự nhận đã chạy các ca này.

Lỗi liền kề đã sửa khi rà: customer stop tái dùng ca phải vẫn giữ hoàn tất dưới khóa; late POST/finally không cập nhật account khác; read chat không clear unread của phạm vi khác; trùng socket không tăng unread; form follow-up không dùng danh sách hết hạn; generic closure không bỏ qua consent; lỗi refresh không tiếp tục cấp CTA nhạy cảm. Giữ luồng báo cáo kỹ thuật/verified onsite riêng, không nhập các sự cố khác nghĩa thành một nghiệp vụ hoặc backfill dữ liệu lịch sử.

## 4. Technical Validation

| Phép kiểm | Trạng thái | Bằng chứng/giới hạn |
| --- | --- | --- |
| git diff --check, hai repo | PASS | exit 0, chỉ whitespace tracked diff |
| Diagnostics editor, 5 file trọng điểm | NOT VERIFIED | tool trả không có lỗi; không thay compiler/full-project validation |
| lint/typecheck/build | NOT VERIFIED | Không chạy trong lượt code-only |
| unit/component/context-doc/PG/E2E | NOT VERIFIED | TEST NOT RUN theo chỉ thị; test source mới/cập nhật chưa chạy |
| Browser 390px/keyboard/reconnect/UAT | NOT VERIFIED | Không mở ứng dụng hoặc dùng dữ liệu thật |
| Mobile/native, docs repo | NOT VERIFIED | Ngoài phạm vi chỉnh sửa |
| CI/DEV/health/migration | NOT VERIFIED | Không push, merge vào dev, deploy hay apply migration |

## 5. Migration, tương thích và bước người dùng tự kiểm

Thêm [migration 1798600000000](src/database/migrations/1798600000000-SupportCaseChangeNotify.ts): chỉ trigger/function tín hiệu, không thêm dữ liệu nghiệp vụ. **MIGRATION NOT RUN**; chưa sửa release whitelist. Muốn kiểm realtime phải review/apply trên DB cô lập qua workflow được phép; không chạy migration runner trực tiếp vào shared DB. Backend cũ thiếu event vẫn có focus/reconnect/manual fallback; field capability thiếu được Web xử lý không cấp quyền. Không thay dependency/env/port hay cấu hình Docker. Rollback source/migration chỉ theo review và chỉ thị riêng; migration down gỡ trigger/function, không xóa hồ sơ.

Chủ dự án tự chạy gate repo và matrix 05: legacy solo trước consent không ghi; pending/decline không đổi order; pause/owner/version sai bị từ chối; intake cạnh tranh; accept/confirm/close/link trên PG; Admin → owner chốt/gỡ giữ; chat hai vai/unowned unread/A→B→A; booking-only/pinned ngoài trang đầu; follow-up ở lịch sử. ACCEPTED chưa có đơn mới được giữ mở theo chính sách bảo thủ trong 02, không tự timeout/hủy lịch. Nếu cần chốt nguồn đã hết hạn, cần chính sách riêng, chưa mở thao tác mới.

**Final status:** code đã bàn giao để người dùng kiểm; REVIEW tự rà / UAT chưa chạy / RELEASE chưa được phép. Không tuyên bố GO REVIEW, GO UAT hoặc production-ready khi gate chưa chạy.
