/**
 * V5: the exit terms the technician reads in the app (SM-V5-2212/05). One version = one fixed text; changing a word means a
 * new version, so a confirmation always names the exact text that was on screen. This DEV/UAT version is labelled as such;
 * the text for real accounts is approved by the FixHome owner first (D05) and ships as a new version.
 */
export interface CooperationTermsSection {
  title: string;
  body: string;
}

export interface CooperationTerms {
  version: string;
  /** Shown above the text while the version is a test version; null for an approved one. */
  environmentLabel: string | null;
  title: string;
  sections: CooperationTermsSection[];
  /** The sentence the technician ticks at step 2. */
  confirmStatement: string;
}

export const COOPERATION_TERMS: CooperationTerms = Object.freeze({
  version: 'cooperation-exit-dev-v1',
  environmentLabel: 'Môi trường kiểm thử',
  title: 'Điều khoản dừng hợp tác với FixHome',
  sections: Object.freeze([
    { title: 'Ngừng nhận đơn mới',
      body: 'Sau khi bạn xác nhận, FixHome sẽ dừng gửi đơn mới và bạn không thể nhận thêm đơn. Việc dừng hợp tác không tự hủy tài khoản.' },
    { title: 'Giữ các đơn đã nhận',
      body: 'Các đơn bạn đã nhận vẫn còn hiệu lực. Bạn tiếp tục hoàn thành theo lịch và xử lý các việc phát sinh, gồm yêu cầu bảo hành hoặc khiếu nại thuộc trách nhiệm của mình. Nếu không thể tiếp tục một đơn, hãy báo bộ phận Hỗ trợ để được hướng dẫn.' },
    { title: 'Khoản bảo đảm',
      body: 'FixHome chỉ giữ khoản bảo đảm riêng theo mức hiển thị trước khi bạn xác nhận, không giữ toàn bộ số dư ví. Khi các đơn cũ đã hoàn thành, thời hạn bảo hành đã hết và mọi yêu cầu bảo hành hoặc khiếu nại đang mở đã được xử lý xong, khoản bảo đảm được gỡ giữ theo quy trình ví. Bạn có thể xem lý do còn giữ và theo dõi trạng thái trong ứng dụng.' },
    { title: 'Xin quay lại',
      body: 'Bạn có thể gửi yêu cầu hợp tác lại từ hồ sơ hiện có, không phải đăng ký từ đầu. FixHome sẽ xác minh và phản hồi. Sau khi được duyệt và đáp ứng các điều kiện nhận đơn hiện hành, bạn có thể nhận đơn trở lại. Gửi yêu cầu hoặc được duyệt quay lại không tự giải phóng khoản bảo đảm đang giữ.' },
  ].map((s) => Object.freeze(s))) as CooperationTermsSection[],
  confirmStatement: 'Tôi đã đọc điều khoản và hiểu rằng tôi sẽ ngừng nhận đơn mới. Các đơn đã nhận vẫn cần hoàn thành.',
});
