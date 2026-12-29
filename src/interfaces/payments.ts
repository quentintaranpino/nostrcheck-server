import { ResultMessagev2 } from "./server.js";

interface Invoice {
    paymentRequest: string;
    paymentHash: string;
    satoshi: number;
    isPaid: boolean;
    createdDate: any;
    expiryDate: any;
    paidDate: any;
    description: any;
    transactionid: number;
    accountid: number;
    preimage: string;
}

// How long an invoice can be paid, and how long a name waits for its payment.
const INVOICE_SECONDS = 24 * 60 * 60;

const emptyInvoice: Invoice = {
    paymentRequest: "",
    paymentHash: "",
    satoshi: 0,
    isPaid: true,
    createdDate: "",
    expiryDate: "",
    paidDate: "",
    description: "",
    transactionid: 0,
    accountid: 0,
    preimage: ""
}

// What the wallet says about an invoice. "unknown" is no answer: nothing that
// would lose a payment may be done on it.
interface InvoiceStatus {
    status: "paid" | "unpaid" | "unknown";
    paiddate: string;
    preimage: string;
}

interface Transaction {
    transactionid: number;
    type: string;
    accountid: number;
    paymentRequest: string;
    paymentHash: string;
    satoshi: number;
    isPaid: boolean;
    preimage: string;
    createdDate: any;
    expiryDate: any;
    paidDate: any;
    comments: any;
}

const emptyTransaction: Transaction = {
    transactionid: 0,
    type: "",
    accountid: 0,
    paymentRequest: "",
    paymentHash: "",
    satoshi: 0,
    isPaid: true,
    preimage: "",
    createdDate: null,
    expiryDate: null,
    paidDate: "",
    comments: ""
}

const accounts = [
    {accountid: 1000, accountname: "Main Wallet", accounttype: "Asset", comments: "Main wallet for holding server funds"},
    {accountid: 1100, accountname: "Users wallets", accounttype: "Asset", comments: "Account for holding user funds"},
    {accountid: 2000, accountname: "Accounts Receivable", accounttype: "Asset", comments: "Pending invoices and receivables from customers"},
    {accountid: 4000, accountname: "Revenue", accounttype: "Revenue", comments: "Account for recording revenue"},
    {accountid: 5000, accountname: "Expenses", accounttype: "Expense", comments: "Account for recording expenses"},
    
];

interface invoiceReturnMessage extends ResultMessagev2 {
    invoice: Invoice;
}

const tableCalculateMode: { [key: string]: "normal" | "reversed" } = {
    "registered": "reversed",
    "mediafiles": "normal",
   
};

export { Invoice, InvoiceStatus, INVOICE_SECONDS, emptyInvoice, Transaction, emptyTransaction, accounts, invoiceReturnMessage, tableCalculateMode}