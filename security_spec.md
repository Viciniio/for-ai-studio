# Security Specification & Threat Model

## Roles & Access Matrix
| Collection | Owner (`uid == userId && email_verified`) | Other Signed-In User | Unauthenticated |
| :--- | :--- | :--- | :--- |
| `/users/{userId}/matches/{matchId}` | Get, List (with `ownerId == uid`), Create, Update (validated) | Deny | Deny |
| `/users/{userId}/experience/{keyHex}` | Get, List (with `ownerId == uid`), Create, Update (validated) | Deny | Deny |
| `/users/{userId}/lossAvoidances/{entryId}` | Get, List (with `ownerId == uid`), Create, Update (validated) | Deny | Deny |
| `/users/{userId}/clientMoves/{boardDocId}` | Get, List (with `ownerId == uid`), Create, Update (validated) | Deny | Deny |
| Any other path | Deny | Deny | Deny |

## Dirty Dozen Edge-Case Validation Payloads
1. **Unauthenticated read/write**: Any request with `request.auth == null` -> DENIED.
2. **Unverified email token**: Signed-in user with `email_verified != true` -> DENIED.
3. **Cross-user access (IDOR)**: `userB` requesting `/users/userA/matches/{id}` -> DENIED.
4. **Broad un-scoped list query**: Query without `where('ownerId', '==', uid)` -> DENIED by `resource.data.ownerId == request.auth.uid`.
5. **OwnerId spoofing on create/update**: `incoming().ownerId != request.auth.uid` or mutating `ownerId` -> DENIED.
6. **Doc ID mismatch / invalid ID format**: `matchId != docId` or `keyHex` containing `/` or `..` -> DENIED (`isValidId` / `isValidHexKey`).
7. **Timestamp spoofing / creation backdating**: `createdAt != request.time` on create or modifying `createdAt` on update -> DENIED.
8. **Payload flooding / unbounded arrays or strings**: `moves.size() > 63`, `aiEvalSummary.size() > 6000`, `rawLine.size() > 256` -> DENIED.
9. **Type / range tampering**: `aiSide` not in `[1, 2]`, `humanSide == aiSide`, `moves[0]` outside `0..8`, `ply != moves.size()` -> DENIED.
10. **Invalid outcome enum**: `outcome: 'admin_override'` -> DENIED.
11. **Monotonic shrink attack on match update**: Updating an existing match with fewer moves (`incoming().moves.size() < existing().moves.size()`) -> DENIED.
12. **Extra unvalidated fields**: Injecting `isAdmin: true` or arbitrary properties -> DENIED by `hasOnly(...)` and `affectedKeys().hasOnly(...)`.
