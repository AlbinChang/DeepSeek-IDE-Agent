/**
 * DuckDB 的 interrupt 是连接级（`connection.interrupt()` 打断当前执行的语句），
 * 不是语句级：取消/超时若直接调用，会把「正在执行的另一条查询」一起打断。
 * 这里把判定抽成纯函数，便于单测锁住“只打断目标请求本身”的语义。
 */
export function shouldInterruptActive(activeRequestId: number | null, targetRequestId: number): boolean {
    return activeRequestId === targetRequestId;
}
