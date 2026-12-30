# Ticket desk: test guide (one box forgets its expectation)

## 2. Tickets

### 2.1 Taking a ticket

1. `/m ticket.take Bob`
   - [ ] Bob is told his ticket number. <!-- expect: tickets.take.told -->
   - [ ] Bob's ticket number is the next one free.
2. **By hand:** open the ticket menu.
   - [ ] The menu lists ticket #42. <!-- expect: tickets.take.menu -->
