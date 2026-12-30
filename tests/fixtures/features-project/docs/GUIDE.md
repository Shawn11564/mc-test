# Ticket desk: test guide

## 1. Setup

- [ ] The server starts and the desk is open.

## 2. Tickets

### 2.1 Taking a ticket

1. `/m ticket.take Bob`
   - [ ] Bob is told his ticket number. <!-- expect: tickets.take.told -->
2. **By hand:** open the ticket menu.
   - [ ] The menu lists ticket #42. <!-- expect: tickets.take.menu -->

### 2.2 One ticket each

1. `/m ticket.twice Bob`
   - [ ] Bob is refused a second ticket. <!-- expect: tickets.once.refused -->
