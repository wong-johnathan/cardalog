import {AuthPage,type AuthSearch} from '../AuthPage';
export const dynamic='force-dynamic';
export const metadata={title:'Create account',robots:{index:false,follow:false}};
export default function Page({searchParams}:{searchParams:AuthSearch}){return <AuthPage mode="register" searchParams={searchParams}/>;}
