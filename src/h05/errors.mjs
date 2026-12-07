// H05 实验工具的公共错误类型。code 用于程序判定，message 保留真实原因。
export class H05Error extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'H05Error';
    this.code = code;
    this.details = details;
  }
}
