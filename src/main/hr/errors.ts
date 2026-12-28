export type HrErrorCode =
  | 'FORBIDDEN'
  | 'HR_NOT_FOUND'
  | 'HR_CONFLICT'
  | 'HR_NO_EMPLOYEE_LINK'
  | 'ATTENDANCE_ALREADY_CLOCKED_IN'
  | 'ATTENDANCE_NOT_CLOCKED_IN'
  | 'ATTENDANCE_ALREADY_CLOCKED_OUT'
  | 'ATTENDANCE_INVALID_INPUT'
  | 'ATTENDANCE_NOT_FOUND'

/** An HR refusal; `code` and `message` reach the renderer unchanged. */
export class HrError extends Error {
  readonly code: HrErrorCode
  constructor(code: HrErrorCode, message: string) {
    super(message)
    this.name = 'HrError'
    this.code = code
  }
}

export type LeaveErrorCode =
  | 'LEAVE_NOT_FOUND'
  | 'LEAVE_INVALID_INPUT'
  | 'LEAVE_OVERLAP'
  | 'LEAVE_BALANCE_EXCEEDED'
  | 'LEAVE_CONFLICT'

export class LeaveError extends Error {
  readonly code: LeaveErrorCode
  constructor(code: LeaveErrorCode, message: string) {
    super(message)
    this.name = 'LeaveError'
    this.code = code
  }
}

export type ExpenseErrorCode =
  | 'EXPENSE_NOT_FOUND'
  | 'EXPENSE_INVALID_INPUT'
  | 'EXPENSE_CONFLICT'
  | 'ACCOUNT_INVALID'

export class ExpenseError extends Error {
  readonly code: ExpenseErrorCode
  constructor(code: ExpenseErrorCode, message: string) {
    super(message)
    this.name = 'ExpenseError'
    this.code = code
  }
}
