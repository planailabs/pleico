/* Copies a column out of SQLite. No headers on purpose: the two functions are all it needs. */
extern const void *sqlite3_column_blob(void *stmt, int col);
int pleico_column_copy(void *stmt, int col, unsigned char *into, unsigned long len) {
    const unsigned char *from = sqlite3_column_blob(stmt, col);
    if (!from) return 0;
    for (unsigned long i = 0; i < len; i++) into[i] = from[i];
    return 1;
}
